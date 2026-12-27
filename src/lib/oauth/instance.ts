import { z } from "zod";

import { requireSession } from "@/lib/edge/auth/session-auth";
import { retryD1Overload } from "@/lib/edge/runtime/d1-overload";
import { readConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import { canonicalOrigin } from "@/lib/instance-origin";

import { documentClients, publicDocumentId } from "./cimd";
import { opaque } from "./core";
import { body, error, registration } from "./http";
import { parseProtocolJson } from "./json";
import { clientScopeCeilingSql, scope, validScopes } from "./scopes";
import type { UserOAuthStore } from "./user-store";
export async function readInstance(env: Env) {
  const value = await retryD1Overload(() => readConfig(env, "instance"));
  if (!value) return null;
  if (
    !canonicalOrigin(value.publicOrigin) ||
    typeof value.epoch !== "string" ||
    !value.epoch
  )
    throw Error("invalid_instance");
  return { publicOrigin: value.publicOrigin, epoch: value.epoch };
}
export const currentEpoch =
  "EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=?)";
const admin = "EXISTS(SELECT 1 FROM users WHERE id=? AND system_role='admin')";
const change = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("origin"),
    publicOrigin: z.string(),
    previous: z.string().nullable(),
    confirm: z.literal(true),
  }),
  z.strictObject({
    action: z.literal("register"),
    client: registration
      .safeExtend({
        client_id: z.string().regex(/^manual:[a-z0-9_-]{1,64}$/),
        token_endpoint_auth_method: z.literal("none").default("none"),
        scope: z.string().refine(validScopes).optional(),
      })
      .strict(),
  }),
  z.strictObject({
    action: z.literal("disable"),
    id: z
      .string()
      .refine(
        (id) =>
          /^manual:[a-z0-9_-]{1,64}$/.test(id) ||
          documentClients.some((c) => c.id === id) ||
          publicDocumentId(id),
      ),
    confirm: z.literal(true),
  }),
  z.strictObject({
    action: z.literal("reset_document"),
    id: z
      .string()
      .refine(
        (id) =>
          documentClients.some((c) => c.id === id) || publicDocumentId(id),
      ),
    confirm: z.literal(true),
  }),
]);
export async function instanceSettings(
  request: Request,
  env: Env,
  store: UserOAuthStore,
) {
  const origin = new URL(request.url).origin;
  if (!canonicalOrigin(origin) || request.headers.has("authorization"))
    return error("access_denied", 403);
  const session = await requireSession(request, env);
  if (session?.systemRole !== "admin") return error("access_denied", 403);
  const instance = await readInstance(env);
  const db = store.db;
  if (request.method === "GET") {
    const clients = await db.all({
      sql: `SELECT id,name,redirects,${clientScopeCeilingSql} AS allowed_scope,disabled FROM oauth_clients c WHERE registration='manual' AND ((disabled=0 AND id LIKE 'manual:%') OR id IN(SELECT value FROM json_each(?)) OR cimd_revision=2) ORDER BY id LIMIT 204`,
      bindings: [JSON.stringify(documentClients.map((c) => c.id))],
    });
    return Response.json({
      candidate: origin,
      publicOrigin: instance?.publicOrigin ?? null,
      epoch: instance?.epoch ?? null,
      clients: clients.results,
    });
  }
  if (
    request.method !== "POST" ||
    request.headers.get("origin") !== origin ||
    request.headers.get("x-insightflare-action") !== "instance"
  )
    return error("access_denied", 403);
  let raw: unknown;
  try {
    raw = parseProtocolJson((await body(request, true)) ?? "");
  } catch {
    return error();
  }
  const parsed = change.safeParse(raw);
  if (!parsed.success) return error();
  const input = parsed.data;
  const actor = session.userId;
  if (input.action === "origin") {
    if (
      input.publicOrigin !== origin ||
      input.previous !== (instance?.epoch ?? null) ||
      instance?.publicOrigin === origin
    )
      return error("invalid_origin", 409);
    const epoch = opaque();
    const mutation = instance
      ? {
          sql: `UPDATE configs SET value_json=json_set(value_json,'$.publicOrigin',?,'$.epoch',?,'$.updatedBy',?),updated_at=unixepoch() WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=? AND ${admin}`,
          bindings: [origin, epoch, actor, instance.epoch, actor],
        }
      : {
          sql: `INSERT INTO configs(config_key,value_json) SELECT 'instance',? WHERE ${admin} ON CONFLICT(config_key) DO NOTHING`,
          bindings: [
            JSON.stringify({ publicOrigin: origin, epoch, updatedBy: actor }),
            actor,
          ],
        };
    // The fresh, server-generated epoch also guards every following statement
    // when a concurrent administrator wins the compare-and-swap.
    const result = await db.batch([
      mutation,
      {
        sql: `UPDATE oauth_grants SET revoked_at=unixepoch() WHERE revoked_at IS NULL AND ${currentEpoch}`,
        bindings: [epoch],
      },
      {
        sql: `DELETE FROM oauth_consents WHERE ${currentEpoch}`,
        bindings: [epoch],
      },
      {
        sql: `UPDATE oauth_clients SET disabled=1 WHERE registration='dynamic' AND ${currentEpoch}`,
        bindings: [epoch],
      },
    ]);
    if (result[0].meta.changes !== 1)
      return error("configuration_changed", 409);
  } else {
    if (!instance || instance.publicOrigin !== origin)
      return error("invalid_origin", 409);
    if (input.action === "reset_document") {
      // Only after explicit disable (including revocation). The next consent
      // must fetch and verify the reviewed document from scratch.
      const result = await db.run({
        sql: `DELETE FROM oauth_clients WHERE registration='manual' AND id=? AND disabled=1 AND ${admin} AND ${currentEpoch}`,
        bindings: [input.id, actor, instance.epoch],
      });
      if (result.meta.changes !== 1) return error("registration_conflict", 409);
    } else if (input.action === "register") {
      const c = input.client;
      const insert = await db.run({
        sql: `INSERT INTO oauth_clients(id,name,redirects,registration,expires_at,application_type,allow_refresh,allowed_scope) SELECT ?,?,?,'manual',253402300799,?,?,? WHERE ${admin} AND ${currentEpoch} AND (SELECT count(*) FROM oauth_clients WHERE registration='manual' AND disabled=0 AND id LIKE 'manual:%')<100 ON CONFLICT(id) DO NOTHING`,
        bindings: [
          c.client_id,
          c.client_name,
          JSON.stringify(c.redirect_uris),
          c.application_type ?? null,
          Number(!c.grant_types || c.grant_types.includes("refresh_token")),
          c.scope ?? scope,
          actor,
          instance.epoch,
        ],
      });
      if (!insert.meta.changes) return error("registration_conflict", 409);
    } else {
      const result = await db.batch([
        {
          sql: `UPDATE oauth_clients SET disabled=1 WHERE id=? AND registration='manual' AND disabled=0 AND ${admin} AND ${currentEpoch}`,
          bindings: [input.id, actor, instance.epoch],
        },
        ...[
          "UPDATE oauth_grants SET revoked_at=unixepoch()",
          "DELETE FROM oauth_consents",
        ].map((sql) => ({
          sql:
            sql +
            " WHERE client_id=? AND EXISTS(SELECT 1 FROM oauth_clients WHERE id=? AND disabled=1)",
          bindings: [input.id, input.id],
        })),
      ]);
      if (!result[0].meta.changes) return error("registration_conflict", 409);
    }
  }
  return Response.json({ ok: true, action: input.action });
}

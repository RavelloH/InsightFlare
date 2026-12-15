import { z } from "zod";

import { readBoundedBody } from "@/lib/api-v1/application/request-budget";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";

import { digest } from "./core";
import { callback } from "./http";
import { parseProtocolJson } from "./json";
import { allSupportedScopes, supported, validScopes } from "./scopes";
import type { UserOAuthStore } from "./user-store";

// Reviewed clients keep their pinned redirects and authentication method.
// Generic public clients use a separate, runtime-gated metadata path.
const chat = "https://chatgpt.com/oauth/client.json";
const keys = "https://chatgpt.com/oauth/jwks.json";
const claudeConfidential =
  "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client";
type JwtAuthentication = { alg: "RS256" | "ES256"; jwks: string };
type ReviewedClient = {
  name: string;
  redirects: string[];
  jwt?: JwtAuthentication;
};
const loopback = ["http://localhost/callback", "http://127.0.0.1/callback"];
const trusted = new Map<string, ReviewedClient>([
  [
    "https://claude.ai/oauth/claude-code-client-metadata",
    { name: "Claude Code", redirects: loopback },
  ],
  [
    "https://claude.ai/oauth/mcp-oauth-client-metadata",
    { name: "Claude", redirects: ["https://claude.ai/api/mcp/auth_callback"] },
  ],
  [
    claudeConfidential,
    {
      name: "Claude",
      redirects: ["https://claude.ai/api/mcp/auth_callback"],
      jwt: { alg: "ES256", jwks: "https://claude.ai/v1/mcp/jwks" },
    },
  ],
  [
    "https://chatgpt.com/oauth/codex/client.json",
    { name: "Codex", redirects: loopback },
  ],
  [
    chat,
    {
      name: "ChatGPT",
      redirects: ["https://chatgpt.com/connector_platform_oauth_redirect"],
      jwt: { alg: "RS256", jwks: keys },
    },
  ],
]);
// Require the actual Workers runtime flag, not a build-time configuration value.
// Never resolve or fetch arbitrary metadata in an unprotected Node runtime.
export function publicMetadataEnabled() {
  return (
    (
      globalThis as typeof globalThis & {
        Cloudflare?: {
          compatibilityFlags?: { global_fetch_strictly_public?: boolean };
        };
      }
    ).Cloudflare?.compatibilityFlags?.global_fetch_strictly_public === true
  );
}
export function publicDocumentId(id: string) {
  if (id.length > 1024 || !id.startsWith("https://") || /[\s\\#?]/.test(id))
    return false;
  try {
    const u = new URL(id);
    if (
      u.href !== id ||
      u.username ||
      u.password ||
      u.pathname === "/" ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(u.hostname) ||
      /\.(localhost|local|internal|lan|test|invalid|onion|home|arpa)$/i.test(
        u.hostname,
      )
    )
      return false;
    // Do not permit a different spelling of a reviewed client's metadata URL.
    return !Array.from(trusted.keys()).some((known) => {
      const p = new URL(known);
      return (
        p.hostname === u.hostname && p.pathname === u.pathname && known !== id
      );
    });
  } catch {
    return false;
  }
}
// Only fixed stage/reason codes and HTTP status enter telemetry. Never log
// arbitrary client URLs, metadata, claims, assertions or credentials.
function documentFailure(stage: string, reason: string, status?: number) {
  currentInvocationLogger()?.warn("oauth.cimd.failed", {
    stage,
    reason,
    ...(status === undefined ? {} : { status }),
  });
}
const cache = new Map<string, { expires: number; data: unknown }>();
async function readDocument(url: string) {
  if (
    !trusted.has(url) &&
    !Array.from(trusted.values()).some((client) => client.jwt?.jwks === url) &&
    !(publicMetadataEnabled() && publicDocumentId(url))
  )
    throw Error("untrusted_client");
  const now = Date.now(),
    hit = cache.get(url);
  if (hit && hit.expires > now) return hit.data;
  cache.delete(url);
  const signal = AbortSignal.timeout(4000);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal,
      // Workers with older compatibility dates reject redirect: "error".
      // Manual mode never follows a redirect; the status check below rejects it.
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
    });
  } catch (error) {
    documentFailure("fetch", "transport");
    throw error;
  }
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== url) ||
    !/^application\/(?:json|jwk-set\+json)(?:\s*;|$)/i.test(
      response.headers.get("content-type") ?? "",
    )
  ) {
    documentFailure("fetch", "invalid_response", response.status);
    await response.body?.cancel();
    throw Error("invalid_metadata");
  }
  const body = await readBoundedBody(response, 16384);
  if (!body.ok) throw Error("invalid_metadata");
  const data = parseProtocolJson(
    new TextDecoder("utf-8", { fatal: true }).decode(body.bytes),
  );
  const cc = response.headers.get("cache-control") ?? "";
  const maxAge = Number(
    cc.match(/(?:^|,)\s*max-age=(\d+)\s*(?:,|$)/i)?.[1] ?? 0,
  );
  const ttl = Math.min(300, maxAge - Number(response.headers.get("age") ?? 0));
  if (ttl > 0 && !/no-store|no-cache|private/i.test(cc)) {
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(url, { data, expires: now + 1000 * ttl });
  }
  return data;
}
const metadata = z.object({
  client_id: z.string(),
  redirect_uris: z.array(z.string()).min(1).max(8),
  token_endpoint_auth_method: z.string(),
  grant_types: z.array(z.string()),
  response_types: z.array(z.string()),
  jwks_uri: z.string().optional(),
  token_endpoint_auth_signing_alg: z.string().optional(),
  scope: z.string().optional(),
});
const genericMetadata = z.object({
  client_id: z.string(),
  client_name: z.string().trim().min(1).max(96).optional(),
  redirect_uris: z
    .array(z.string().refine((v) => !!callback(v)))
    .min(1)
    .max(8),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z
    .array(z.string())
    .min(1)
    .max(8)
    .optional(),
  grant_types: z
    .array(z.enum(["authorization_code", "refresh_token"]))
    .min(1)
    .max(2)
    .optional(),
  response_types: z.tuple([z.literal("code")]).optional(),
  application_type: z.enum(["web", "native"]).optional(),
  scope: z.string().optional(),
});
type GenericClient = {
  name: string;
  redirects: string[];
  allowedScope: string;
  allowRefresh: number;
};
async function genericClient(id: string): Promise<GenericClient | null> {
  if (!publicMetadataEnabled() || !publicDocumentId(id)) return null;
  const parsed = genericMetadata.safeParse(await readDocument(id));
  if (!parsed.success) return null;
  const d = parsed.data;
  const methods = d.token_endpoint_auth_methods_supported;
  // Negotiate only the public method. Never downgrade a private-only client.
  if (
    d.client_id !== id ||
    (methods
      ? !methods.includes("none") ||
        (d.token_endpoint_auth_method !== undefined &&
          !methods.includes(d.token_endpoint_auth_method))
      : d.token_endpoint_auth_method !== "none") ||
    new Set(d.redirect_uris).size !== d.redirect_uris.length ||
    (d.grant_types &&
      (!d.grant_types.includes("authorization_code") ||
        new Set(d.grant_types).size !== d.grant_types.length)) ||
    (d.application_type === "web" &&
      d.redirect_uris.some((v) => callback(v)?.protocol !== "https:"))
  )
    return null;
  return {
    name: d.client_name ?? new URL(id).hostname,
    redirects: [...d.redirect_uris].sort(),
    allowedScope: allSupportedScopes,
    allowRefresh: Number(d.grant_types?.includes("refresh_token") ?? true),
  };
}
export async function verifiedClient(id: string) {
  const pin = trusted.get(id);
  if (!pin) return genericClient(id);
  const doc = metadata.parse(await readDocument(id));
  if (
    doc.client_id !== id ||
    !doc.grant_types.includes("authorization_code") ||
    !doc.grant_types.includes("refresh_token") ||
    !doc.response_types.includes("code") ||
    doc.redirect_uris.length !== pin.redirects.length ||
    !pin.redirects.every((uri) => doc.redirect_uris.includes(uri))
  )
    return null;
  if (
    pin.jwt
      ? doc.token_endpoint_auth_method !== "private_key_jwt" ||
        doc.jwks_uri !== pin.jwt.jwks ||
        doc.token_endpoint_auth_signing_alg !== pin.jwt.alg
      : doc.token_endpoint_auth_method !== "none"
  )
    return null;
  return pin;
}
// Increment for a reviewed capability change. Authentication/redirect changes
// require explicit revocation and re-registration, never an in-place upgrade.
const revision = 1;
export const documentClients = Array.from(trusted, ([id, { name }]) => ({
  id,
  name,
}));
const scope = [...supported].sort().join(" ");
function binding(id: string, redirects: string[]) {
  const jwt = trusted.get(id)?.jwt;
  return digest(
    JSON.stringify([
      id,
      [...redirects].sort(),
      jwt ? ["private_key_jwt", jwt.alg, jwt.jwks] : ["none"],
    ]),
  );
}
type Registration = {
  client_id: string;
  redirects: string;
  cimd_binding: string | null;
  cimd_revision: number;
  allowed_scope?: string;
  allow_refresh?: number;
};
export function currentBinding(row: Registration) {
  const id = row.client_id;
  if (!id.startsWith("https://")) return true;
  const pin = trusted.get(id);
  let stored;
  try {
    stored = z.array(z.string()).safeParse(JSON.parse(row.redirects));
  } catch {
    return false;
  }
  if (!pin)
    return (
      row.cimd_revision === 2 &&
      publicDocumentId(id) &&
      stored.success &&
      !!row.allowed_scope &&
      validScopes(row.allowed_scope) &&
      (row.allow_refresh === 0 || row.allow_refresh === 1) &&
      row.cimd_binding ===
        genericBinding(id, stored.data, row.allowed_scope, row.allow_refresh)
    );
  if (row.cimd_revision > revision) return false;
  if (
    !stored.success ||
    JSON.stringify(stored.data.sort()) !==
      JSON.stringify([...pin.redirects].sort())
  )
    return false;
  // Pre-0056 registrations were public except for the ChatGPT RS256 client.
  const active = binding(id, pin.redirects);
  return row.cimd_revision === 0
    ? row.cimd_binding === null && legacyBindings.has(active)
    : row.cimd_binding === active;
}
const legacyBindings = new Set([
  "JKCholSJ7UDCOsGhR2Yg5BWSlCtAuKncIsxAHaj_IWs", // Claude Code
  "iVEhmyrfRvn3T15sOaNffP7gawUKh89OjPiZpvALdK0", // Claude
  "PdSC-qyFADU_RWSz3EwoNWsbs5L-bVxZj2GkuLKnq2M", // Codex
  "6rVRTqh6bgMn_zfRP7_7DIuhhvByD1fy3GpUsc-0EcU", // ChatGPT
]);
async function synchronize(
  store: UserOAuthStore,
  id: string,
  pin: { name: string; redirects: string[] },
) {
  const fingerprint = binding(id, pin.redirects);
  const read = () =>
    store.db.first<Registration & { allowed_scope: string; disabled: number }>({
      sql: "SELECT id AS client_id,redirects,cimd_revision,cimd_binding,allowed_scope,disabled FROM oauth_clients WHERE id=? AND registration='manual' AND secret_hash IS NULL AND expires_at>unixepoch() AND EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=?)",
      bindings: [id, store.epoch],
    });
  const found = await read();
  if (found && (found.disabled || !currentBinding(found))) return false;
  if (found?.cimd_revision === revision && found.allowed_scope === scope)
    return true;
  // CAS includes the previous binding and instance epoch. Never touch grants,
  // issued_scope or the disabled flag, even on concurrent first registration.
  await store.db.run({
    sql: `INSERT INTO oauth_clients(id,name,redirects,registration,expires_at,allowed_scope,cimd_revision,cimd_binding)
 SELECT ?,?,?,'manual',253402300799,?,?,? WHERE EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=?)
 ON CONFLICT(id) DO UPDATE SET allowed_scope=excluded.allowed_scope,cimd_revision=excluded.cimd_revision,cimd_binding=excluded.cimd_binding
 WHERE registration='manual' AND disabled=0 AND secret_hash IS NULL AND cimd_revision=? AND cimd_binding IS ? AND redirects=? AND allowed_scope=?`,
    bindings: [
      id,
      pin.name,
      JSON.stringify(pin.redirects),
      scope,
      revision,
      fingerprint,
      store.epoch,
      found?.cimd_revision ?? -1,
      found?.cimd_binding ?? null,
      found?.redirects ?? "",
      found?.allowed_scope ?? "",
    ],
  });
  const actual = await read();
  return (
    !!actual &&
    !actual.disabled &&
    currentBinding(actual) &&
    actual.cimd_revision === revision &&
    actual.allowed_scope === scope
  );
}
function genericBinding(
  id: string,
  redirects: string[],
  allowedScope: string,
  allowRefresh: number,
) {
  return digest(
    JSON.stringify([
      2,
      id,
      [...redirects].sort(),
      "none",
      allowedScope,
      allowRefresh,
    ]),
  );
}
async function synchronizeGeneric(
  store: UserOAuthStore,
  id: string,
  client: GenericClient,
) {
  const fingerprint = genericBinding(
    id,
    client.redirects,
    client.allowedScope,
    client.allowRefresh,
  );
  const read = () =>
    store.db.first<
      Registration & {
        disabled: number;
        allowed_scope: string;
        allow_refresh: number;
      }
    >({
      sql: "SELECT id AS client_id,redirects,cimd_binding,cimd_revision,allowed_scope,allow_refresh,disabled FROM oauth_clients WHERE id=? AND registration='manual' AND secret_hash IS NULL AND expires_at>unixepoch() AND EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=?)",
      bindings: [id, store.epoch],
    });
  const found = await read();
  if (found) {
    if (found.disabled || !currentBinding(found)) return false;
    // A changed security binding may never silently update an existing grant.
    // Keep legacy binding fingerprints intact; remote scope is not a security policy.
    if (
      found.cimd_binding !==
      genericBinding(
        id,
        client.redirects,
        found.allowed_scope,
        client.allowRefresh,
      )
    ) {
      await store.db.run({
        sql: "UPDATE oauth_clients SET disabled=1 WHERE id=? AND disabled=0 AND cimd_revision=2 AND cimd_binding=? AND EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=?)",
        bindings: [id, found.cimd_binding, store.epoch],
      });
      return false;
    }
    return true;
  }
  // Bound stored arbitrary metadata registrations, including disabled rows.
  // The single INSERT is atomic with the quota and epoch check.
  await store.db.run({
    sql: "INSERT INTO oauth_clients(id,name,redirects,registration,expires_at,allowed_scope,allow_refresh,cimd_revision,cimd_binding) SELECT ?,?,?,'manual',unixepoch()+15552000,?,?,2,? WHERE EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=?) AND (SELECT count(*) FROM oauth_clients WHERE cimd_revision=2)<100 ON CONFLICT(id) DO NOTHING",
    bindings: [
      id,
      client.name,
      JSON.stringify(client.redirects),
      client.allowedScope,
      client.allowRefresh,
      fingerprint,
      store.epoch,
    ],
  });
  const actual = await read();
  return (
    !!actual &&
    !actual.disabled &&
    currentBinding(actual) &&
    actual.cimd_binding === fingerprint
  );
}
export async function ensureDocumentClient(store: UserOAuthStore, id: string) {
  let stage = "metadata";
  try {
    const pin = trusted.has(id);
    const client = pin ? await verifiedClient(id) : await genericClient(id);
    if (!client) {
      documentFailure(stage, "rejected");
      return false;
    }
    stage = "registration";
    const registered = pin
      ? await synchronize(store, id, client)
      : "allowRefresh" in client &&
        (await synchronizeGeneric(store, id, client));
    if (!registered) documentFailure(stage, "rejected");
    return registered;
  } catch {
    documentFailure(stage, "exception");
    return false;
  }
}
function decode(part: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw Error("invalid_jwt");
  return parseProtocolJson(
    new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.from(part, "base64url"),
    ),
  );
}
export async function authenticateDocumentClient(
  store: UserOAuthStore,
  id: string,
  form: URLSearchParams,
  issuer: string,
  endpoint: string,
) {
  try {
    if (form.has("client_secret") || !(await ensureDocumentClient(store, id)))
      return false;
    const jwt = trusted.get(id)?.jwt;
    if (!jwt)
      return (
        !form.has("client_assertion") && !form.has("client_assertion_type")
      );
    if (
      form.get("client_assertion_type") !==
      "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"
    )
      return false;
    const parts = (form.get("client_assertion") ?? "").split(".");
    if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[2])) return false;
    const header = z
      .strictObject({
        alg: z.literal(jwt.alg),
        typ: z.literal("JWT").optional(),
        kid: z.string().min(1).max(128),
      })
      .parse(decode(parts[0]));
    const claims = z
      .object({
        iss: z.literal(id),
        sub: z.literal(id),
        aud: z.string(),
        jti: z.string().min(1).max(256),
        iat: z.number().int(),
        exp: z.number().int(),
        nbf: z.number().int().optional(),
      })
      .parse(decode(parts[1]));
    const now = Math.floor(Date.now() / 1000);
    if (
      ![issuer, endpoint].includes(claims.aud) ||
      claims.exp <= now ||
      claims.exp > now + 300 ||
      claims.iat < now - 300 ||
      claims.iat > now + 30 ||
      claims.exp <= claims.iat ||
      (claims.nbf ?? 0) > now
    )
      return false;
    const jwks = z
      .object({
        keys: z.array(z.object({ kid: z.string() }).passthrough()).max(12),
      })
      .parse(await readDocument(jwt.jwks));
    const matched = jwks.keys.filter((k) => k.kid === header.kid);
    if (matched.length !== 1) return false;
    const shared = { kid: z.string(), use: z.literal("sig") };
    const jwk =
      jwt.alg === "RS256"
        ? z
            .object({
              ...shared,
              kty: z.literal("RSA"),
              alg: z.literal("RS256"),
              n: z.string(),
              e: z.string(),
            })
            .parse(matched[0])
        : z
            .object({
              ...shared,
              kty: z.literal("EC"),
              alg: z.literal("ES256"),
              crv: z.literal("P-256"),
              x: z.string(),
              y: z.string(),
            })
            .parse(matched[0]);
    const algorithm =
      jwt.alg === "RS256"
        ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
        : { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, [
      "verify",
    ]);
    if (
      !(await crypto.subtle.verify(
        algorithm,
        key,
        new Uint8Array(Buffer.from(parts[2], "base64url")),
        new TextEncoder().encode(parts[0] + "." + parts[1]),
      ))
    )
      return false;
    const inserted = await store.db.run({
      sql: "INSERT INTO oauth_limits(bucket,hits,expires_at) VALUES(?,1,?) ON CONFLICT(bucket) DO NOTHING",
      bindings: ["jwt:" + digest(id + "|" + claims.jti), claims.exp],
    });
    return inserted.meta.changes === 1;
  } catch {
    return false;
  }
}

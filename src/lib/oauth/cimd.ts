import { z } from "zod";

import { readBoundedBody } from "@/lib/api-v1/application/request-budget";

import { digest } from "./core";
import { parseProtocolJson } from "./json";
import { supported } from "./scopes";
import type { OAuthStore } from "./store";

// No user-provided URL reaches fetch. Only these reviewed metadata endpoints,
// redirect bindings and key source are trusted. Workers use public-only fetch.
// Changes to these bindings require explicit review, not a silent DB update.
const chat = "https://chatgpt.com/oauth/client.json";
const keys = "https://chatgpt.com/oauth/jwks.json";
const loopback = ["http://localhost/callback", "http://127.0.0.1/callback"];
const trusted = new Map<string, { name: string; redirects: string[] }>([
  [
    "https://claude.ai/oauth/claude-code-client-metadata",
    { name: "Claude Code", redirects: loopback },
  ],
  [
    "https://claude.ai/oauth/mcp-oauth-client-metadata",
    { name: "Claude", redirects: ["https://claude.ai/api/mcp/auth_callback"] },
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
    },
  ],
]);
const cache = new Map<string, { expires: number; data: unknown }>();
async function readDocument(url: string) {
  if (!trusted.has(url) && url !== keys) throw Error("untrusted_client");
  const now = Date.now(),
    hit = cache.get(url);
  if (hit && hit.expires > now) return hit.data;
  cache.delete(url);
  const signal = AbortSignal.timeout(4000);
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    signal,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
  });
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== url) ||
    !/^application\/(?:json|jwk-set\+json)(?:\s*;|$)/i.test(
      response.headers.get("content-type") ?? "",
    )
  ) {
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
  if (ttl > 0 && !/no-store|no-cache|private/i.test(cc))
    cache.set(url, { data, expires: now + 1000 * ttl });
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
export async function verifiedClient(id: string) {
  const pin = trusted.get(id);
  if (!pin) return null;
  const doc = metadata.parse(await readDocument(id));
  if (
    doc.client_id !== id ||
    !doc.grant_types.includes("authorization_code") ||
    !doc.grant_types.includes("refresh_token") ||
    !doc.response_types.includes("code") ||
    doc.scope !== undefined ||
    doc.redirect_uris.length !== pin.redirects.length ||
    !pin.redirects.every((uri) => doc.redirect_uris.includes(uri))
  )
    return null;
  if (
    id === chat
      ? doc.token_endpoint_auth_method !== "private_key_jwt" ||
        doc.jwks_uri !== keys ||
        doc.token_endpoint_auth_signing_alg !== "RS256"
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
  return digest(
    JSON.stringify([
      id,
      [...redirects].sort(),
      id === chat ? ["private_key_jwt", "RS256", keys] : ["none"],
    ]),
  );
}
type Registration = {
  client_id: string;
  redirects: string;
  cimd_binding: string | null;
  cimd_revision: number;
};
export function currentBinding(row: Registration) {
  const id = row.client_id;
  if (!id.startsWith("https://")) return true;
  const pin = trusted.get(id);
  if (!pin || row.cimd_revision > revision) return false;
  const stored = z.array(z.string()).safeParse(JSON.parse(row.redirects));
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
  store: OAuthStore,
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
export async function ensureDocumentClient(store: OAuthStore, id: string) {
  try {
    const pin = await verifiedClient(id);
    return !!pin && (await synchronize(store, id, pin));
  } catch {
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
  store: OAuthStore,
  id: string,
  form: URLSearchParams,
  issuer: string,
  endpoint: string,
) {
  try {
    if (form.has("client_secret") || !(await ensureDocumentClient(store, id)))
      return false;
    if (id !== chat)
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
        alg: z.literal("RS256"),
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
        keys: z
          .array(
            z.object({
              kid: z.string(),
              kty: z.literal("RSA"),
              use: z.literal("sig"),
              alg: z.literal("RS256"),
              n: z.string(),
              e: z.string(),
            }),
          )
          .max(12),
      })
      .parse(await readDocument(keys));
    const matched = jwks.keys.filter((k) => k.kid === header.kid);
    if (matched.length !== 1) return false;
    const key = await crypto.subtle.importKey(
      "jwk",
      matched[0],
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    if (
      !(await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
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

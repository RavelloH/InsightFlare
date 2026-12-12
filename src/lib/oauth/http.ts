import { z } from "zod";

import {
  inspectJsonBudget,
  readBoundedBody,
} from "@/lib/api-v1/application/request-budget";

import { digest, exchange, matches, opaque } from "./core";
import { scope, supported, validScopes } from "./scopes";
import type { OAuthStore } from "./store";
export function error(code = "invalid_request", status = 400) {
  return Response.json({ error: code }, { status });
}
export function unique(params: URLSearchParams) {
  return params.size <= 24 && new Set(params.keys()).size === params.size;
}
export async function body(request: Request, json = false) {
  const type = request.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (
    type !== (json ? "application/json" : "application/x-www-form-urlencoded")
  )
    return null;
  const result = await readBoundedBody(request, 16384);
  if (!result.ok) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(result.bytes);
  } catch {
    return null;
  }
}
export function callback(value: string) {
  if (!value || value.length > 2048 || /[\s\\#]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      url.href.includes("@") ||
      ["state", "code", "error", "iss"].some((k) => url.searchParams.has(k))
    )
      return null;
    if (
      url.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    )
      return url;
    if (
      url.protocol === "https:" &&
      /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) &&
      !url.hostname.endsWith(".localhost")
    )
      return url;
  } catch {
    return null;
  }
  return null;
}
export function registered(uri: string, allowed: string[]) {
  const url = callback(uri);
  if (!url) return false;
  return allowed.some((value) => {
    if (value === uri) return true;
    const base = callback(value);
    if (
      !base ||
      base.protocol !== "http:" ||
      url.protocol !== "http:" ||
      base.hostname !== url.hostname
    )
      return false;
    return (
      value.replace(
        /^(http:\/\/[^/?:]+|http:\/\/\[::1\])(?::\d+)?(?=\/|$)/,
        "$1",
      ) ===
      uri.replace(/^(http:\/\/[^/?:]+|http:\/\/\[::1\])(?::\d+)?(?=\/|$)/, "$1")
    );
  });
}
const registration = z.strictObject({
  client_name: z.string().trim().min(1).max(96).default("Unnamed application"),
  redirect_uris: z
    .array(z.string().refine((v) => !!callback(v)))
    .min(1)
    .max(8),
  token_endpoint_auth_method: z
    .enum(["none", "client_secret_post"])
    .default("none"),
  grant_types: z
    .array(z.enum(["authorization_code", "refresh_token"]))
    .max(2)
    .refine((v) => v.includes("authorization_code"))
    .optional(),
  response_types: z.tuple([z.literal("code")]).optional(),
  scope: z.string().refine(validScopes).optional(),
  client_uri: z.string().max(1024).optional(),
  logo_uri: z.string().max(1024).optional(),
});
export async function allow(
  store: OAuthStore,
  request: Request,
  action: string,
  max: number,
) {
  const now = Math.floor(Date.now() / 60000);
  const key = digest(
    action + "|" + (request.headers.get("cf-connecting-ip") || "local"),
  );
  const result = await store.db.run({
    sql: `INSERT INTO oauth_limits(bucket,hits,expires_at) VALUES(?,1,?)
 ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN expires_at<=unixepoch() THEN 1 ELSE hits+1 END,expires_at=excluded.expires_at WHERE expires_at<=unixepoch() OR hits<?`,
    bindings: [key, (now + 1) * 60, max],
  });
  return result.meta.changes === 1;
}
export async function oauthEndpoint(
  request: Request,
  store: OAuthStore,
  issuer: string,
) {
  const { pathname } = new URL(request.url);
  const api = pathname === "/.well-known/oauth-protected-resource/api/v1";
  const resource = issuer + (api ? "/api/v1" : "/mcp");
  if (
    request.method === "GET" &&
    pathname === "/.well-known/oauth-authorization-server"
  )
    return Response.json({
      issuer,
      authorization_endpoint: issuer + "/authorize",
      registration_endpoint: issuer + "/oauth/register",
      token_endpoint: issuer + "/oauth/token",
      revocation_endpoint: issuer + "/oauth/revoke",
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      revocation_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
      ],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: supported,
    });
  if (
    request.method === "GET" &&
    (api || pathname === "/.well-known/oauth-protected-resource/mcp")
  )
    return Response.json({
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: api ? [scope, "analysis:read"] : supported,
    });
  if (request.method !== "POST" || request.headers.has("authorization"))
    return error();
  const register = pathname === "/oauth/register";
  const raw = await body(request, register);
  if (!raw) return error();
  if (!(await allow(store, request, pathname, register ? 10 : 120)))
    return error("temporarily_unavailable", 429);
  if (register) {
    let input: unknown;
    try {
      input = JSON.parse(raw);
    } catch {
      return error("invalid_client_metadata");
    }
    if (!inspectJsonBudget(input).ok) return error();
    const parsed = registration.safeParse(input);
    if (!parsed.success) return error("invalid_client_metadata");
    const { client_name, redirect_uris, token_endpoint_auth_method } =
      parsed.data;
    const client_id = opaque(),
      client_secret =
        token_endpoint_auth_method === "none" ? undefined : opaque();
    const expires = Math.floor(Date.now() / 1000) + 180 * 86400;
    await store.db.run({
      sql: "INSERT INTO oauth_clients(id,name,redirects,secret_hash,registration,expires_at) VALUES(?,?,?,?,'dynamic',?)",
      bindings: [
        client_id,
        client_name,
        JSON.stringify(redirect_uris),
        client_secret ? digest(client_secret) : null,
        expires,
      ],
    });
    return Response.json(
      {
        client_name,
        redirect_uris,
        token_endpoint_auth_method,
        client_id,
        client_secret,
        client_secret_expires_at: client_secret ? expires : undefined,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: parsed.data.scope ?? scope,
      },
      { status: 201 },
    );
  }
  const form = new URLSearchParams(raw);
  if (!unique(form)) return error();
  const clientId = form.get("client_id") || "";
  const client = await store.db.first<{ secret_hash: string | null }>({
    sql: "SELECT secret_hash FROM oauth_clients WHERE id=? AND disabled=0 AND expires_at>unixepoch()",
    bindings: [clientId],
  });
  if (
    !client ||
    (client.secret_hash
      ? !matches(form.get("client_secret") || "", client.secret_hash)
      : form.has("client_secret"))
  )
    return error("invalid_client", 401);
  if (pathname === "/oauth/revoke") {
    const token = form.get("token");
    if (!token) return error();
    await store.revoke(clientId, token);
    return new Response(null, { status: 200 });
  }
  if (pathname !== "/oauth/token") return error();
  const common = {
    clientId,
    resource: form.get("resource") ?? undefined,
    allowedResources: [issuer + "/mcp", issuer + "/api/v1"],
    scope: form.get("scope") ?? undefined,
  };
  const grant = form.get("grant_type");
  if (grant !== "authorization_code" && grant !== "refresh_token")
    return error("unsupported_grant_type");
  const result = await exchange(
    store,
    grant === "authorization_code"
      ? {
          ...common,
          kind: "code",
          token: form.get("code") || "",
          verifier: form.get("code_verifier") || "",
          redirect: form.get("redirect_uri") || "",
        }
      : { ...common, kind: "refresh", token: form.get("refresh_token") || "" },
  );
  return result ? Response.json(result) : error("invalid_grant");
}

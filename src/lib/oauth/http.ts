import { z } from "zod";

import { readBoundedBody } from "@/lib/api-v1/application/request-budget";
import { hashPassword, verifyPassword } from "@/lib/edge/admin/auth";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";

import { authenticateDocumentClient } from "./cimd";
import { digest, exchange, opaque } from "./core";
import { parseProtocolJson } from "./json";
import {
  allSupportedScopes,
  connectionScope,
  supported,
  validScopeRequest,
} from "./scopes";
import type { UserOAuthStore } from "./user-store";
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
// Ignore unknown extensions without persisting or reflecting them (RFC 7591).
export const registration = z
  .object({
    application_type: z.enum(["web", "native"]).optional(),
    client_name: z
      .string()
      .trim()
      .min(1)
      .max(96)
      .default("Unnamed application"),
    redirect_uris: z
      .array(z.string().refine((v) => !!callback(v)))
      .min(1)
      .max(8),
    token_endpoint_auth_method: z
      .enum(["none", "client_secret_post"])
      .default("none"),
    grant_types: z
      .array(
        z.enum([
          "authorization_code",
          "refresh_token",
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        ]),
      )
      .max(3)
      .refine(
        (v) => v.includes("authorization_code") && new Set(v).size === v.length,
      )
      .transform((grants) =>
        grants.filter(
          (grant) => grant !== "urn:ietf:params:oauth:grant-type:jwt-bearer",
        ),
      )
      .optional(),
    response_types: z.tuple([z.literal("code")]).optional(),
    scope: z.string().refine(validScopeRequest).optional(),
    client_uri: z.string().max(1024).optional(),
    logo_uri: z.string().max(1024).optional(),
  })
  .refine(
    (v) =>
      new Set(v.redirect_uris).size === v.redirect_uris.length &&
      v.redirect_uris.every(
        (uri) =>
          v.application_type !== "web" || callback(uri)?.protocol === "https:",
      ),
  );
export async function allow(
  store: UserOAuthStore,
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
  store: UserOAuthStore,
  issuer: string,
) {
  const { pathname } = new URL(request.url);
  const resource = issuer + "/mcp";
  if (
    request.method === "GET" &&
    pathname === "/.well-known/oauth-authorization-server"
  )
    return Response.json({
      issuer,
      client_id_metadata_document_supported: true,
      token_endpoint_auth_signing_alg_values_supported: ["RS256", "ES256"],
      authorization_response_iss_parameter_supported: true,
      authorization_endpoint: issuer + "/authorize",
      registration_endpoint: issuer + "/oauth/register",
      token_endpoint: issuer + "/oauth/token",
      revocation_endpoint: issuer + "/oauth/revoke",
      token_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
        "private_key_jwt",
      ],
      revocation_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
        "private_key_jwt",
      ],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [connectionScope, ...supported],
    });
  if (
    request.method === "GET" &&
    pathname === "/.well-known/oauth-protected-resource/mcp"
  )
    return Response.json({
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: [connectionScope, ...supported],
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
      input = parseProtocolJson(raw);
    } catch {
      currentInvocationLogger()?.warn("oauth.registration.rejected", {
        reason: "invalid_json",
      });
      return error("invalid_client_metadata");
    }

    const parsed = registration.safeParse(input);
    if (!parsed.success) {
      currentInvocationLogger()?.warn("oauth.registration.rejected", {
        reason: "invalid_metadata",
      });
      return error("invalid_client_metadata");
    }
    const { client_name, redirect_uris, token_endpoint_auth_method } =
      parsed.data;
    const client_id = opaque(),
      client_secret =
        token_endpoint_auth_method === "none" ? undefined : opaque();
    const grants = parsed.data.grant_types ?? [
      "authorization_code",
      "refresh_token",
    ];
    const allowed = allSupportedScopes;
    const expires = Math.floor(Date.now() / 1000) + 180 * 86400;
    const inserted = await store.db.run({
      sql: "INSERT INTO oauth_clients(id,name,redirects,secret_hash,registration,expires_at,application_type,allow_refresh,allowed_scope) SELECT ?,?,?,?,'dynamic',?,?,?,? WHERE EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=?)",
      bindings: [
        client_id,
        client_name,
        JSON.stringify(redirect_uris),
        client_secret ? await hashPassword(client_secret) : null,
        expires,
        parsed.data.application_type ?? null,
        Number(grants.includes("refresh_token")),
        allowed,
        store.epoch,
      ],
    });
    if (!inserted.meta.changes) return error("temporarily_unavailable", 409);
    return Response.json(
      {
        client_name,
        redirect_uris,
        token_endpoint_auth_method,
        client_id,
        client_secret,
        client_secret_expires_at: client_secret ? expires : undefined,
        grant_types: grants,
        application_type: parsed.data.application_type,
        response_types: ["code"],
        scope: connectionScope,
      },
      { status: 201 },
    );
  }
  const form = new URLSearchParams(raw);
  if (!unique(form)) return error();
  const clientId = form.get("client_id") || "";
  const client = await store.db.first<{
    secret_hash: string | null;
    allow_refresh: number;
  }>({
    sql: "SELECT secret_hash,allow_refresh FROM oauth_clients WHERE id=? AND disabled=0 AND expires_at>unixepoch()",
    bindings: [clientId],
  });
  if (!client) {
    currentInvocationLogger()?.warn("oauth.client_auth.rejected", {
      reason: "unknown_or_inactive_client",
    });
    return error("invalid_client", 401);
  }
  if (
    client.secret_hash
      ? !(await verifyPassword(
          form.get("client_secret") || "",
          client.secret_hash,
        ))
      : form.has("client_secret")
  ) {
    currentInvocationLogger()?.warn("oauth.client_auth.rejected", {
      reason: "client_secret_mismatch",
    });
    return error("invalid_client", 401);
  }
  if (clientId.startsWith("https://")) {
    if (
      !(await authenticateDocumentClient(
        store,
        clientId,
        form,
        issuer,
        issuer + pathname,
      ))
    ) {
      currentInvocationLogger()?.warn("oauth.client_auth.rejected", {
        reason: "document_authentication_failed",
      });
      return error("invalid_client", 401);
    }
  } else if (
    form.has("client_assertion") ||
    form.has("client_assertion_type")
  ) {
    currentInvocationLogger()?.warn("oauth.client_auth.rejected", {
      reason: "unexpected_assertion",
    });
    return error("invalid_client", 401);
  }
  if (pathname === "/oauth/revoke") {
    const token = form.get("token");
    if (!token) return error();
    await store.revoke(clientId, token);
    return new Response(null, { status: 200 });
  }
  if (pathname !== "/oauth/token") return error();
  let invalidScope = false;
  const common = {
    onInvalidScope: () => {
      invalidScope = true;
    },
    clientId,
    resource: form.get("resource") ?? undefined,
    allowedResources: [issuer + "/mcp"],
    scope: form.get("scope") ?? undefined,
  };
  const grant = form.get("grant_type");
  if (grant !== "authorization_code" && grant !== "refresh_token")
    return error("unsupported_grant_type");
  if (grant === "refresh_token" && !client.allow_refresh)
    return error("unauthorized_client");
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
  return result
    ? Response.json(result)
    : error(invalidScope ? "invalid_scope" : "invalid_grant");
}

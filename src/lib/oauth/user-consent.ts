import {
  extractSessionToken,
  requireSession,
} from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

import {
  documentClients,
  ensureDocumentClient,
  publicDocumentId,
  publicMetadataEnabled,
} from "./cimd";
import { challengePattern, digest, opaque } from "./core";
import { allow, callback, error, registered, unique } from "./http";
import { authorizationScopeHint } from "./scopes";
import { editHintCookie, UserGrantService } from "./user-grants";
import type { UserOAuthStore } from "./user-store";
export async function beginUserConsent(
  request: Request,
  env: Env,
  store: UserOAuthStore,
  issuer: string,
) {
  const url = new URL(request.url),
    db = store.db;
  const params = url.searchParams;
  if (
    request.headers.has("authorization") ||
    url.search.length > 4096 ||
    params.size > 24 ||
    !unique(new URLSearchParams([...params].filter(([key]) => key !== "scope")))
  )
    return error();
  if (request.method !== "GET") return error();
  const requested = authorizationScopeHint(params);
  const session = await requireSession(request, env);
  const language =
    request.headers
      .get("accept-language")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase() ?? "";
  const index = language.startsWith("ja")
    ? 3
    : /^zh-(tw|hk|hant)/.test(language)
      ? 2
      : language.startsWith("zh")
        ? 1
        : 0;
  const locale = ["en", "zh", "zh-tw", "ja"][index];

  if (!session) {
    // No database writes, rate-limit buckets, client registration or remote
    // metadata fetches before login. Forward only the protocol parameters.
    const id = params.get("client_id") ?? "",
      redirect = params.get("redirect_uri") ?? "";
    const resource = params.get("resource") ?? issuer + "/mcp";
    if (
      !id ||
      id.length > 1024 ||
      !callback(redirect) ||
      params.get("response_type") !== "code" ||
      params.get("code_challenge_method") !== "S256" ||
      !challengePattern.test(params.get("code_challenge") ?? "") ||
      resource !== issuer + "/mcp" ||
      requested === null
    )
      return error();
    const next = new URLSearchParams();
    for (const key of [
      "client_id",
      "redirect_uri",
      "response_type",
      "code_challenge_method",
      "code_challenge",
      "resource",
      "scope",
      "state",
    ]) {
      const value =
        key === "scope" && params.has(key) ? requested : params.get(key);
      if (value !== null) next.set(key, value);
    }
    const path = "/authorize?" + next.toString();
    if (path.length > 4106) return error();
    const login = new URL("/" + locale + "/login", issuer);
    login.searchParams.set("next", path);
    return new Response(null, {
      status: 303,
      headers: {
        Location: login.href,
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
      },
    });
  }
  const id = params.get("client_id") || "",
    redirect = params.get("redirect_uri") || "",
    challenge = params.get("code_challenge") || "",
    resource = params.get("resource") ?? issuer + "/mcp";
  if (!(await allow(store, request, "consent", 30)))
    return error("temporarily_unavailable", 429);
  const generic =
    id.startsWith("https://") && !documentClients.some((c) => c.id === id);
  if (generic) {
    if (
      !publicMetadataEnabled() ||
      !publicDocumentId(id) ||
      !callback(redirect) ||
      params.get("response_type") !== "code" ||
      params.get("code_challenge_method") !== "S256" ||
      !challengePattern.test(challenge) ||
      resource !== issuer + "/mcp" ||
      requested === null
    )
      return error("invalid_client", 403);
    if (!(await allow(store, request, "cimd-public", 10)))
      return error("temporarily_unavailable", 429);
  }
  if (id.startsWith("https://") && !(await ensureDocumentClient(store, id)))
    return error("invalid_client", 403);
  const client = await db.first<{
    name: string;
    redirects: string;
  }>({
    sql: "SELECT name,redirects FROM oauth_clients WHERE id=? AND disabled=0 AND expires_at>unixepoch()",
    bindings: [id],
  });
  if (!client || !registered(redirect, JSON.parse(client.redirects)))
    return error();
  function reject(reason: string) {
    const target = new URL(redirect);
    target.searchParams.set("iss", issuer);
    target.searchParams.set("error", reason);
    if (params.has("state"))
      target.searchParams.set("state", params.get("state")!);
    return new Response(null, {
      status: 303,
      headers: { Location: target.href },
    });
  }
  if (params.get("response_type") !== "code")
    return reject("unsupported_response_type");
  if (
    params.get("code_challenge_method") !== "S256" ||
    !challengePattern.test(challenge)
  )
    return reject("invalid_request");
  if (resource !== issuer + "/mcp") return reject("invalid_target");
  // The requested scope is only an untrusted consent preset.
  if (requested === null) return reject("invalid_scope");

  const handle = opaque();
  const saved = {
    requested,
    redirect,
    resource,
    challenge,
    state: params.get("state"),
  };
  const sessionHash = digest(extractSessionToken(request));
  const hint = await new UserGrantService(db, issuer, store.epoch).editHint(
    request,
    session.userId,
    sessionHash,
    id,
    saved,
  );
  const inserted = await db.run({
    sql: "INSERT INTO oauth_consents(hash,client_id,user_id,session_hash,request_json,expires_at) SELECT ?,?,?,?,?,unixepoch()+600 WHERE EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=? AND json_extract(value_json,'$.publicOrigin')=?) AND EXISTS(SELECT 1 FROM oauth_clients WHERE id=? AND disabled=0 AND expires_at>unixepoch())",
    bindings: [
      digest(handle),
      id,
      session.userId,
      sessionHash,
      JSON.stringify({ ...saved, hint }),
      store.epoch,
      issuer,
      id,
    ],
    tag: "oauth.v2.consent.begin",
  });
  if (!inserted.meta.changes) return error("access_denied", 403);
  return new Response(null, {
    status: 303,
    headers: {
      ...(hint
        ? {
            "Set-Cookie": `${editHintCookie}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
          }
        : {}),
      Location:
        "/" + locale + "/authorize?handle=" + encodeURIComponent(handle),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

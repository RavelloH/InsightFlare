import {
  extractSessionToken,
  requireSession,
} from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

import { challengePattern, digest, opaque } from "./core";
import { allow, body, error, registered, unique } from "./http";
import { optionalScopes, permitted, scope, validScopes } from "./scopes";
import type { OAuthStore } from "./store";

function escape(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
const eligible = `FROM sites s JOIN team_members m ON m.team_id=s.team_id JOIN teams t ON t.id=m.team_id
 WHERE m.user_id=? AND json_type(m.site_ids_json)='array' AND
 (json_array_length(m.site_ids_json)=0 OR s.id IN (SELECT value FROM json_each(m.site_ids_json)))`;
type Consent = {
  requested: string;
  redirect: string;
  challenge: string;
  resource: string;
  state: string | null;
};
function documentResponse(content: string) {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
 <title>InsightFlare · Authorize</title><style>html{color-scheme:light dark;font:16px/1.6 system-ui}main{max-width:30rem;margin:8vh auto;padding:1.5rem;overflow-wrap:anywhere}button,select{font:inherit;padding:.6rem;max-width:100%}select{display:block;width:100%;margin:.5rem 0 1rem}button{margin-right:.6rem}</style>
 <main>${content}</main>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
        "Cache-Control": "no-store",
      },
    },
  );
}
export async function consent(
  request: Request,
  env: Env,
  store: OAuthStore,
  issuer: string,
) {
  const url = new URL(request.url),
    db = store.db;
  let params = url.searchParams;
  if (
    request.headers.has("authorization") ||
    url.search.length > 4096 ||
    !unique(params)
  )
    return error();
  const post = request.method === "POST";
  if (post && request.headers.get("origin") !== issuer)
    return error("access_denied", 403);
  if (!post && request.method !== "GET") return error();
  const session = await requireSession(request, env);
  const zh = request.headers.get("accept-language")?.startsWith("zh");

  const browser = request.headers
    .get("cookie")
    ?.match(/(?:^|;\s*)__Host-if_oauth=([\w-]{43})(?:;|$)/)?.[1];
  if (post && !session) return error("access_denied", 403);
  if (!post && params.has("resume")) {
    const resume = params.get("resume") ?? "";
    if (
      !session ||
      !browser ||
      params.size !== 1 ||
      !challengePattern.test(resume)
    )
      return error("access_denied", 403);
    const pending = await db.first<{ request_params: string }>({
      sql: "DELETE FROM oauth_login_requests WHERE hash=? AND expires_at>unixepoch() RETURNING request_params",
      bindings: [digest(resume + "." + browser)],
    });
    if (!pending) return error("access_denied", 403);
    params = new URLSearchParams(pending.request_params);
  }
  const sessionHash = digest(extractSessionToken(request));
  if (!post) {
    const id = params.get("client_id") || "",
      redirect = params.get("redirect_uri") || "",
      challenge = params.get("code_challenge") || "",
      resource = params.get("resource") ?? issuer + "/mcp";
    if (
      params.get("response_type") !== "code" ||
      params.get("code_challenge_method") !== "S256" ||
      !challengePattern.test(challenge) ||
      ![issuer + "/mcp", issuer + "/api/v1"].includes(resource) ||
      (resource === issuer + "/api/v1" &&
        (params.get("scope") ?? scope)
          .split(" ")
          .some((s) => s !== scope && s !== "analysis:read")) ||
      !validScopes(params.get("scope") ?? scope)
    )
      return error();
    const client = await db.first<{ name: string; redirects: string }>({
      sql: "SELECT name,redirects FROM oauth_clients WHERE id=? AND disabled=0 AND expires_at>unixepoch()",
      bindings: [id],
    });
    if (!client || !registered(redirect, JSON.parse(client.redirects)))
      return error();
    if (!(await allow(store, request, "consent", 30)))
      return error("temporarily_unavailable", 429);

    if (!session) {
      const nonce = browser ?? opaque(),
        resume = opaque();
      const resumeParams = new URLSearchParams({
        client_id: id,
        redirect_uri: redirect,
        code_challenge: challenge,
        resource,
        code_challenge_method: "S256",
        response_type: "code",
        scope: params.get("scope") ?? scope,
      });
      if (params.has("state")) resumeParams.set("state", params.get("state")!);
      await db.run({
        sql: "INSERT INTO oauth_login_requests(hash,client_id,request_params,expires_at) VALUES(?,?,?,unixepoch()+600)",
        bindings: [digest(resume + "." + nonce), id, resumeParams.toString()],
      });
      const login = new URL(zh ? "/zh/login" : "/en/login", issuer);
      login.searchParams.set("next", "/authorize?resume=" + resume);
      return new Response(null, {
        status: 303,
        headers: {
          Location: login.href,
          "Set-Cookie":
            "__Host-if_oauth=" +
            nonce +
            "; Secure; Path=/; HttpOnly; SameSite=Lax; Max-Age=600",
        },
      });
    }
    const user = session.userId;
    const sites = await db.all<{
      id: string;
      name: string;
      team: string;
      domain: string;
    }>({
      sql: `SELECT s.id,s.name,t.name AS team,s.domain ${eligible} ORDER BY t.name,s.name,s.id LIMIT 200`,
      bindings: [user],
    });
    const handle = opaque();
    const saved: Consent = {
      requested: params.get("scope") ?? scope,
      redirect,
      resource,
      challenge,
      state: params.get("state"),
    };
    await db.run({
      sql: "INSERT INTO oauth_consents(hash,client_id,user_id,session_hash,request_json,expires_at) VALUES(?,?,?,?,?,unixepoch()+600)",
      bindings: [digest(handle), id, user, sessionHash, JSON.stringify(saved)],
    });
    const host = new URL(redirect);
    return documentResponse(`<strong>InsightFlare</strong><h1>${zh ? "授权访问" : "Authorize access"}</h1>
 <p>${escape(session.displayName || session.username)} · ${escape(resource)}</p>
 <p><bdi>${escape(client.name)}</bdi> (${zh ? "未经验证" : "unverified"})</p>
 <p>${zh ? "回调地址" : "Callback"} · <bdi>${escape(host.host)}</bdi> ${host.protocol === "http:" ? "(loopback)" : ""}</p>
 <p>${zh ? "基础权限为读取所选站点的汇总分析数据。" : "Base permission: read aggregate analytics for one site."} <code>${scope}</code></p>
 <form method="post" action="/authorize"><input type="hidden" name="handle" value="${handle}">
 <label>${zh ? "选择站点" : "Choose a site"}<select required name="site"><option value="">—</option>${sites.results.map((s) => `<option value="${escape(s.id)}">${escape(s.team + " / " + s.name + " · " + s.domain)}</option>`).join("")}</select></label>
 ${Object.entries(optionalScopes)
   .filter(
     ([key]) =>
       saved.requested.split(" ").includes(key) &&
       (key !== "system:read" || session.systemRole === "admin"),
   )
   .map(
     ([key, labels]) =>
       `<p><label><input type="checkbox" name="${key}" value="yes"> ${labels[zh ? 1 : 0]} <code>${key}</code></label></p>`,
   )
   .join("")}
 <button name="decision" value="deny" formnovalidate>${zh ? "拒绝" : "Deny"}</button><button name="decision" value="approve">${zh ? "允许" : "Allow"}</button></form>`);
  }
  if (!session) return error("access_denied", 403);
  const user = session.userId;
  const form = new URLSearchParams((await body(request)) ?? "");
  const decision = form.get("decision"),
    site = form.get("site") || "",
    hash = digest(form.get("handle") || "");
  if (!unique(form) || !["approve", "deny"].includes(decision || ""))
    return error();
  const pending = await db.first<{ request_json: string; client_id: string }>({
    sql: "SELECT request_json,client_id FROM oauth_consents WHERE hash=? AND user_id=? AND session_hash=? AND expires_at>unixepoch() AND decision_id IS NULL",
    bindings: [hash, user, sessionHash],
  });
  if (!pending) return error();
  const saved = JSON.parse(pending.request_json) as Consent;
  if (![issuer + "/mcp", issuer + "/api/v1"].includes(saved.resource))
    return error();
  const id = opaque(),
    code = opaque(),
    approve = decision === "approve";
  const selected = [
    scope,
    ...Object.keys(optionalScopes).filter((key) => form.get(key) === "yes"),
  ];
  if (
    approve &&
    (!validScopes(selected.join(" ")) ||
      selected.some((key) => !saved.requested.split(" ").includes(key)))
  )
    return error("invalid_scope");
  const privileged = selected.some(
    (key) => !permitted(key, "member", "admin").includes(key),
  );
  const system = selected.includes("system:read");
  const statements = [
    {
      sql: `UPDATE oauth_consents SET decision_id=? WHERE hash=? AND user_id=? AND session_hash=? AND expires_at>unixepoch() AND decision_id IS NULL
 AND EXISTS(SELECT 1 FROM oauth_clients WHERE id=oauth_consents.client_id AND disabled=0 AND expires_at>unixepoch())`,
      bindings: [id, hash, user, sessionHash],
    },
  ];
  if (approve)
    statements.push(
      {
        sql: `INSERT INTO oauth_grants(id,client_id,user_id,team_id,resource,redirect_uri,scope,expires_at)
 SELECT ?,?,m.user_id,m.team_id,?,?,?,unixepoch()+7776000 ${eligible} AND s.id=? AND (?='no' OR m.role IN ('owner','admin')) AND (?='no' OR EXISTS(SELECT 1 FROM users WHERE id=m.user_id AND system_role='admin')) AND EXISTS(SELECT 1 FROM oauth_consents WHERE decision_id=?)`,
        bindings: [
          id,
          pending.client_id,
          saved.resource,
          saved.redirect,
          selected.join(" "),
          user,
          site,
          privileged ? "yes" : "no",
          system ? "yes" : "no",
          id,
        ],
      },
      {
        sql: "INSERT INTO oauth_grant_sites SELECT id,? FROM oauth_grants WHERE id=?",
        bindings: [site, id],
      },
      {
        sql: "INSERT INTO oauth_credentials(hash,grant_id,version,kind,challenge,expires_at,purge_at) SELECT ?,id,version,'code',?,unixepoch()+300,unixepoch()+300 FROM oauth_grants WHERE id=?",
        bindings: [digest(code), saved.challenge, id],
      },
    );
  const results = await db.batch(statements);
  if (results.some((r) => r.meta.changes !== 1))
    return error("access_denied", 403);
  const target = new URL(saved.redirect);
  if (saved.state !== null) target.searchParams.set("state", saved.state);
  target.searchParams.set(
    approve ? "code" : "error",
    approve ? code : "access_denied",
  );
  const href = escape(target.href);
  return documentResponse(
    `<meta http-equiv="refresh" content="0;url=${href}"><a rel="noreferrer" href="${href}">${zh ? "返回应用" : "Return to application"}</a>`,
  );
}

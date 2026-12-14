import {
  extractSessionToken,
  requireSession,
} from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

import { ensureDocumentClient } from "./cimd";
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
function documentResponse(content: string, interactive = false) {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
 <title>InsightFlare · Authorize</title><style>html{color-scheme:light dark;font:16px/1.6 system-ui}main{max-width:30rem;margin:8vh auto;padding:1.5rem;overflow-wrap:anywhere}button,select{font:inherit;padding:.6rem;max-width:100%}select{display:block;width:100%;margin:.5rem 0 1rem}button{margin-right:.6rem}</style>
 <main>${content}</main>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        "Referrer-Policy": interactive ? "strict-origin" : "no-referrer",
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
  const label = (en: string, zh: string, tw: string, ja: string) =>
    [en, zh, tw, ja][index];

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
  const form = new URLSearchParams(post ? ((await body(request)) ?? "") : "");
  const decision = form.get("decision"),
    siteIds = form.getAll("site"),
    hash = digest(form.get("handle") || "");
  form.delete("site");
  const navigating = decision === "search" || decision === "next";
  if (
    post &&
    (!unique(form) ||
      (!navigating && decision !== "approve" && decision !== "deny"))
  )
    return error();
  if (
    decision !== "deny" &&
    (siteIds.length > 100 ||
      new Set(siteIds).size !== siteIds.length ||
      siteIds.some((s) => !s || s.length > 120))
  )
    return error();
  const pending =
    post && session
      ? await db.first<{ request_json: string; client_id: string }>({
          sql: "SELECT request_json,client_id FROM oauth_consents WHERE hash=? AND user_id=? AND session_hash=? AND expires_at>unixepoch() AND decision_id IS NULL",
          bindings: [hash, session.userId, sessionHash],
        })
      : null;
  if (post && !pending) return error();
  if (navigating && pending) {
    const saved = JSON.parse(pending.request_json) as Consent;
    params = new URLSearchParams({
      client_id: pending.client_id,
      redirect_uri: saved.redirect,
      resource: saved.resource,
      scope: saved.requested,
      code_challenge: saved.challenge,
      code_challenge_method: "S256",
      response_type: "code",
      site_search: form.get("site_search") ?? "",
      site_after: decision === "next" ? (form.get("site_after") ?? "") : "",
    });
    if (saved.state !== null) params.set("state", saved.state);
  }
  if (!post || navigating) {
    const id = params.get("client_id") || "",
      redirect = params.get("redirect_uri") || "",
      challenge = params.get("code_challenge") || "",
      resource = params.get("resource") ?? issuer + "/mcp";
    if (!(await allow(store, request, "consent", 30)))
      return error("temporarily_unavailable", 429);
    if (id.startsWith("https://") && !(await ensureDocumentClient(store, id)))
      return error("invalid_client", 403);
    const client = await db.first<{
      name: string;
      redirects: string;
      allowed_scope: string;
    }>({
      sql: "SELECT name,redirects,allowed_scope FROM oauth_clients WHERE id=? AND disabled=0 AND expires_at>unixepoch()",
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
    if (![issuer + "/mcp", issuer + "/api/v1"].includes(resource))
      return reject("invalid_target");
    const requested = params.get("scope") ?? scope;
    if (
      !validScopes(requested) ||
      requested
        .split(" ")
        .some(
          (s) =>
            !client.allowed_scope.split(" ").includes(s) ||
            (resource === issuer + "/api/v1" &&
              s !== scope &&
              s !== "analysis:read"),
        )
    )
      return reject("invalid_scope");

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
      const inserted = await db.run({
        sql: "INSERT INTO oauth_login_requests(hash,client_id,request_params,expires_at) SELECT ?,?,?,unixepoch()+600 WHERE EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=?)",
        bindings: [
          digest(resume + "." + nonce),
          id,
          resumeParams.toString(),
          store.epoch,
        ],
      });
      if (!inserted.meta.changes) return error("access_denied", 403);
      const login = new URL("/" + locale + "/login", issuer);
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
    const search = (params.get("site_search") ?? "").trim().slice(0, 96);
    const after = (params.get("site_after") ?? "").slice(0, 120);
    type Site = {
      teamId: string;
      id: string;
      name: string;
      team: string;
      domain: string;
    };
    const sites = await db.all<Site>({
      sql: `SELECT t.id AS teamId,s.id,s.name,t.name AS team,s.domain ${eligible} AND s.id>? AND instr(lower(t.name||' '||s.name||' '||s.domain),lower(?))>0 ORDER BY s.id LIMIT 101`,
      bindings: [user, after, search],
    });
    const retained = siteIds.length
      ? (
          await db.all<Site>({
            sql: `SELECT t.id AS teamId,s.id,s.name,t.name AS team,s.domain ${eligible} AND s.id IN (SELECT value FROM json_each(?)) ORDER BY s.id`,
            bindings: [user, JSON.stringify(siteIds)],
          })
        ).results
      : [];
    const visible = [
      ...retained,
      ...sites.results.slice(0, 100).filter((s) => !siteIds.includes(s.id)),
    ];
    const teams = new Map(visible.map((s) => [s.teamId, s.team]));
    const handle = navigating ? form.get("handle")! : opaque();
    const saved: Consent = {
      requested: params.get("scope") ?? scope,
      redirect,
      resource,
      challenge,
      state: params.get("state"),
    };
    if (!navigating) {
      const inserted = await db.run({
        sql: "INSERT INTO oauth_consents(hash,client_id,user_id,session_hash,request_json,expires_at) SELECT ?,?,?,?,?,unixepoch()+600 WHERE EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=?)",
        bindings: [
          digest(handle),
          id,
          user,
          sessionHash,
          JSON.stringify(saved),
          store.epoch,
        ],
      });
      if (!inserted.meta.changes) return error("access_denied", 403);
    }
    const host = new URL(redirect);
    return documentResponse(
      `<strong>InsightFlare</strong><h1>${label("Authorize access", "授权访问", "授權存取", "アクセスを許可")}</h1>
 <p>${escape(session.displayName || session.username)} · ${escape(resource)}</p>
 <p><bdi>${escape(client.name)}</bdi> (${id.startsWith("https://") ? escape(new URL(id).host) : label("unverified", "未经验证", "未經驗證", "未確認")})</p>
 <p>${label("Callback", "回调地址", "回呼網址", "コールバック")} · <bdi>${escape(host.host)}</bdi> ${host.protocol === "http:" ? "(loopback)" : ""}</p>
 <p>${label("Base permission: read aggregate analytics for selected sites.", "基础权限为读取所选站点的汇总分析数据。", "基本權限為讀取所選網站的彙總分析資料。", "選択したサイトの集計データの読み取りを許可します。")} <code>${scope}</code></p>
 <form method="post" action="/authorize"><input type="hidden" name="handle" value="${handle}"><input type="hidden" name="site_after" value="${escape(sites.results[99]?.id ?? "")}"><label>${label("Search team, site or domain", "搜索团队、站点或域名", "搜尋團隊、網站或網域", "チーム、サイト、ドメインを検索")} <input name="site_search" maxlength="96" value="${escape(search)}"></label><button name="decision" value="search">${label("Search", "搜索", "搜尋", "検索")}</button>
 ${sites.results.length > 100 ? `<button name="decision" value="next">${label("Next page", "下一页", "下一頁", "次へ")}</button>` : ""}
 <fieldset><legend>${label("Select sites in one team. Future sites are excluded.", "勾选同一团队下的站点，新增站点不会自动授权", "勾選同一團隊下的網站，新增網站不會自動授權", "同じチームのサイトを選択してください。今後追加されるサイトは対象外です。")}</legend>
 ${visible
   .map(
     (s) =>
       `<label style="display:block"><input type="checkbox" name="site" value="${escape(s.id)}" ${siteIds.includes(s.id) ? "checked" : ""}> ${escape(s.team + " / " + s.name + " · " + s.domain)}</label>`,
   )
   .join("")}</fieldset>
 <fieldset><legend>${label("Or leave sites unchecked and authorize one team. Connect again for another team.", "或取消勾选站点，改为授权一个团队。其他团队需单独连接。", "或取消勾選網站，改為授權一個團隊。其他團隊需單獨連線。", "サイトを未選択にしてチーム単位で許可できます。別のチームには再接続してください。")}</legend>
 <select name="team" aria-label="${label("Team", "团队", "團隊", "チーム")}"><option value="">—</option>${Array.from(teams, ([id, name]) => `<option value="${escape(id)}">${escape(name)} · ${escape(id)}</option>`).join("")}</select>
 <label><input type="checkbox" name="dynamic" value="yes">${label("Include all accessible sites in this team, including future sites.", "授权该团队全部可访问站点，包括未来新增站点。", "授權該團隊所有可存取網站，包含未來新增網站。", "今後追加されるサイトを含め、このチームのアクセス可能な全サイトを許可します。")}</label></fieldset>
 ${Object.entries(optionalScopes)
   .filter(
     ([key]) =>
       saved.requested.split(" ").includes(key) &&
       (key !== "system:read" || session.systemRole === "admin"),
   )
   .map(
     ([key, labels]) =>
       `<p><label><input type="checkbox" name="${key}" value="yes"> ${labels[index]} <code>${key}</code></label></p>`,
   )
   .join("")}
 <button name="decision" value="deny" formnovalidate>${label("Deny", "拒绝", "拒絕", "拒否")}</button><button name="decision" value="approve">${label("Allow", "允许", "允許", "許可")}</button></form>`,
      true,
    );
  }
  if (!session) return error("access_denied", 403);
  const user = session.userId;
  const team = form.get("team") ?? "",
    dynamic = form.get("dynamic") === "yes";
  if (
    decision === "approve" &&
    (dynamic
      ? !team || team.length > 120 || siteIds.length > 0
      : !!team || !siteIds.length)
  )
    return error();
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
        sql: `INSERT INTO oauth_grants(id,client_id,user_id,team_id,resource,redirect_uri,scope,expires_at,dynamic_team)
 SELECT ?,?,m.user_id,m.team_id,?,?,?,unixepoch()+7776000,${dynamic ? 1 : 0} ${eligible} AND ${dynamic ? "m.team_id=?" : "s.id IN (SELECT value FROM json_each(?))"} AND (?='no' OR m.role IN ('owner','admin')) AND (?='no' OR EXISTS(SELECT 1 FROM users WHERE id=m.user_id AND system_role='admin')) AND EXISTS(SELECT 1 FROM oauth_consents WHERE decision_id=?) GROUP BY m.team_id,m.user_id HAVING COUNT(*)${dynamic ? ">" : "="}CAST(? AS INTEGER)`,
        bindings: [
          id,
          pending.client_id,
          saved.resource,
          saved.redirect,
          selected.join(" "),
          user,
          dynamic ? team : JSON.stringify(siteIds),
          privileged ? "yes" : "no",
          system ? "yes" : "no",
          id,
          String(siteIds.length),
        ],
      },
      {
        sql: "INSERT INTO oauth_grant_sites SELECT g.id,v.value FROM oauth_grants g,json_each(?) v WHERE g.id=?",
        bindings: [JSON.stringify(siteIds), id],
      },
      {
        sql: "INSERT INTO oauth_credentials(hash,grant_id,version,kind,challenge,expires_at,purge_at) SELECT ?,id,version,'code',?,unixepoch()+300,unixepoch()+300 FROM oauth_grants WHERE id=?",
        bindings: [digest(code), saved.challenge, id],
      },
    );
  const results = await db.batch(statements);
  if (results.some((r, i) => r.meta.changes !== (i === 2 ? siteIds.length : 1)))
    return error("access_denied", 403);
  const target = new URL(saved.redirect);
  target.searchParams.set("iss", issuer);
  if (saved.state !== null) target.searchParams.set("state", saved.state);
  target.searchParams.set(
    approve ? "code" : "error",
    approve ? code : "access_denied",
  );
  const href = escape(target.href);
  return documentResponse(
    `<meta http-equiv="refresh" content="0;url=${href}"><a rel="noreferrer" href="${href}">${label("Return to application", "返回应用", "返回應用程式", "アプリに戻る")}</a>`,
  );
}

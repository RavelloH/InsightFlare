import { requireSession } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

import { body, error, unique } from "./http";
import { permitted, validScopes } from "./scopes";
import type { OAuthStore } from "./store";

export async function manage(
  request: Request,
  env: Env,
  store: OAuthStore,
  issuer: string,
) {
  if (request.headers.has("authorization")) return error("access_denied", 403);
  const session = await requireSession(request, env);
  if (!session) return error("access_denied", 401);
  const user = session.userId;
  if (request.method === "GET") {
    const filters = new URL(request.url).searchParams;
    const offset = Number(filters.get("offset") ?? 0);
    const team = filters.get("team") ?? "";
    const q = filters.get("q")?.trim() ?? "";
    const status = filters.get("status") ?? "";
    if (
      team.length > 128 ||
      q.length > 128 ||
      !["", "active", "inactive"].includes(status)
    )
      return error();
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000)
      return error();
    const rows = await store.db.all<{
      redirect_uri: string;
      scope: string;
      role: string;
      sites: string;
    }>({
      sql: `SELECT g.id,g.team_id,g.revoked_at IS NOT NULL AS revoked,g.dynamic_team,g.resource,c.name,t.name AS team,group_concat(s.name,', ') AS site,json_group_array(json_object('id',s.id,'name',s.name)) FILTER (WHERE s.id IS NOT NULL) AS sites,min(g.expires_at,c.expires_at) AS expires_at,m.role,g.scope,g.redirect_uri,g.created_at,g.last_used_at,
 (g.revoked_at IS NULL AND g.expires_at>unixepoch() AND c.expires_at>unixepoch() AND c.disabled=0 AND count(s.id)>0
 AND EXISTS(SELECT 1 FROM oauth_credentials a WHERE a.grant_id=g.id AND a.version=g.version AND a.kind IN ('access','refresh') AND a.consumed_by IS NULL AND a.expires_at>unixepoch())) AS active
 FROM oauth_grants g JOIN oauth_clients c ON g.client_id=c.id JOIN teams t ON t.id=g.team_id
 JOIN team_members m ON m.user_id=g.user_id AND m.team_id=g.team_id
 LEFT JOIN sites s ON s.team_id=t.id AND (g.dynamic_team=1 OR EXISTS(SELECT 1 FROM oauth_grant_sites r WHERE r.grant_id=g.id AND r.site_id=s.id)) AND json_type(m.site_ids_json)='array' AND
 (json_array_length(m.site_ids_json)=0 OR s.id IN (SELECT value FROM json_each(m.site_ids_json)))
 WHERE g.user_id=? AND g.resource IN (?,?) AND (?='' OR g.team_id=?) AND instr(lower(c.name),lower(?))>0 GROUP BY g.id HAVING (?='' OR active=?) ORDER BY g.created_at DESC,g.id LIMIT 51 OFFSET ?`,
      bindings: [
        user,
        issuer + "/mcp",
        issuer + "/api/v1",
        team,
        team,
        q,
        status,
        status === "active" ? 1 : 0,
        offset,
      ],
    });
    return Response.json({
      url: issuer + "/mcp",
      next: rows.results.length > 50 ? offset + 50 : null,
      grants: rows.results
        .slice(0, 50)
        .map(({ redirect_uri, role, sites, ...row }) => ({
          ...row,
          sites: JSON.parse(sites),
          scope: permitted(row.scope, role, session.systemRole).join(" "),
          host: new URL(redirect_uri).host,
        })),
    });
  }
  if (request.method !== "POST" || request.headers.get("origin") !== issuer)
    return error("access_denied", 403);
  const params = new URLSearchParams((await body(request)) ?? "");
  const mode = params.get("mode"),
    id = params.get("id");
  if (
    !unique(params) ||
    !id ||
    (mode !== "remove_site" &&
      mode !== "client" &&
      mode !== "grant" &&
      mode !== "restrict")
  )
    return error();
  if (mode === "remove_site") {
    const result = await store.db.run({
      sql: `DELETE FROM oauth_grant_sites WHERE grant_id=? AND site_id=? AND EXISTS(SELECT 1 FROM oauth_grants WHERE id=? AND user_id=? AND revoked_at IS NULL) AND EXISTS(SELECT 1 FROM oauth_grant_sites r JOIN sites s ON s.id=r.site_id JOIN oauth_grants g ON g.id=r.grant_id AND g.team_id=s.team_id JOIN team_members m ON m.team_id=g.team_id AND m.user_id=g.user_id WHERE r.grant_id=? AND r.site_id<>? AND (json_array_length(m.site_ids_json)=0 OR r.site_id IN(SELECT value FROM json_each(m.site_ids_json))))`,
      bindings: [id, params.get("site"), id, user, id, params.get("site")],
    });
    return result.meta.changes === 1
      ? new Response(null, { status: 204 })
      : error();
  }
  if (mode === "restrict") {
    const target = params.get("scope") ?? "analytics:read";
    if (!validScopes(target)) return error("invalid_scope");
    const result = await store.db.run({
      sql: "UPDATE oauth_grants SET scope=? WHERE user_id=? AND id=? AND revoked_at IS NULL AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE instr(' '||oauth_grants.scope||' ',' '||value||' ')=0)",
      bindings: [target, user, id, JSON.stringify(target.split(" "))],
    });
    if (!result.meta.changes) return error("invalid_scope");
    return new Response(null, { status: 204 });
  }
  await store.db.run({
    sql: `UPDATE oauth_grants SET revoked_at=unixepoch() WHERE user_id=? AND revoked_at IS NULL AND
 (id=? OR (?='client' AND client_id=(SELECT client_id FROM oauth_grants WHERE user_id=? AND id=?)))`,
    bindings: [user, id, mode, user, id],
  });
  return new Response(null, { status: 204 });
}

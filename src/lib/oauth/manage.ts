import { requireSession } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

import { body, error, unique } from "./http";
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
    const rows = await store.db.all<{ redirect_uri: string }>({
      sql: `SELECT g.id,g.resource,c.name,t.name AS team,s.name AS site,g.scope,g.redirect_uri,g.created_at,g.last_used_at,
 (g.revoked_at IS NULL AND g.expires_at>unixepoch() AND c.expires_at>unixepoch() AND c.disabled=0 AND s.id IS NOT NULL
 AND EXISTS(SELECT 1 FROM oauth_credentials a WHERE a.grant_id=g.id AND a.version=g.version AND a.kind IN ('access','refresh') AND a.consumed_by IS NULL AND a.expires_at>unixepoch())) AS active
 FROM oauth_grants g JOIN oauth_clients c ON g.client_id=c.id JOIN teams t ON t.id=g.team_id
 JOIN team_members m ON m.user_id=g.user_id AND m.team_id=g.team_id
 LEFT JOIN oauth_grant_sites r ON r.grant_id=g.id LEFT JOIN sites s ON s.id=r.site_id AND s.team_id=t.id AND
 (json_array_length(m.site_ids_json)=0 OR s.id IN (SELECT value FROM json_each(m.site_ids_json)))
 WHERE g.user_id=? AND g.resource IN (?,?) ORDER BY active DESC,g.created_at DESC,g.id LIMIT 100`,
      bindings: [user, issuer + "/mcp", issuer + "/api/v1"],
    });
    return Response.json({
      url: issuer + "/mcp",
      grants: rows.results.map(({ redirect_uri, ...row }) => ({
        ...row,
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
    (mode !== "client" && mode !== "grant" && mode !== "restrict")
  )
    return error();
  if (mode === "restrict") {
    await store.db.run({
      sql: "UPDATE oauth_grants SET scope='analytics:read' WHERE user_id=? AND id=? AND revoked_at IS NULL AND instr(' '||scope||' ',' analytics:read ')>0",
      bindings: [user, id],
    });
    return new Response(null, { status: 204 });
  }
  await store.db.run({
    sql: `UPDATE oauth_grants SET revoked_at=unixepoch() WHERE user_id=? AND revoked_at IS NULL AND
 (id=? OR (?='client' AND client_id=(SELECT client_id FROM oauth_grants WHERE user_id=? AND id=?)))`,
    bindings: [user, id, mode, user, id],
  });
  return new Response(null, { status: 204 });
}

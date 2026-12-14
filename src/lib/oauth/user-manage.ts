import { requireSession } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

import { grantSiteAccess } from "./grant-access";
import { body, error, unique } from "./http";
import type { UserOAuthStore } from "./user-store";

const clientTypes = new Map([
  ["https://chatgpt.com/oauth/client.json", "chatgpt"],
  ["https://chatgpt.com/oauth/codex/client.json", "codex"],
  ["https://claude.ai/oauth/claude-code-client-metadata", "claude-code"],
  ["https://claude.ai/oauth/mcp-oauth-client-metadata", "claude"],
]);
const reachable = `FROM team_members m JOIN sites s ON s.team_id=m.team_id WHERE m.user_id=g.user_id AND ${grantSiteAccess}`;
const epoch =
  "EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=? AND json_extract(value_json,'$.publicOrigin')=?)";
const live =
  "g.revoked_at IS NULL AND g.expires_at>unixepoch() AND c.expires_at>unixepoch() AND c.disabled=0";
export async function manageUserGrants(
  request: Request,
  env: Env,
  store: UserOAuthStore,
  issuer: string,
) {
  if (
    new URL(request.url).origin !== issuer ||
    request.headers.has("authorization")
  )
    return error("access_denied", 403);
  const session = await requireSession(request, env);
  if (!session) return error("access_denied", 401);
  const user = session.userId;
  if (request.method === "GET") {
    const p = new URL(request.url).searchParams,
      offset = Number(p.get("offset") ?? 0),
      team = p.get("team") ?? "",
      q = p.get("q")?.trim() ?? "",
      status = p.get("status") ?? "",
      resourceType = p.get("resourceType") ?? "";
    if (
      !unique(p) ||
      team.length > 128 ||
      q.length > 128 ||
      !["", "mcp", "api"].includes(resourceType) ||
      !["", "active", "inactive"].includes(status) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > 100000
    )
      return error();
    type Row = {
      id: string;
      client_id: string;
      name: string;
      redirect_uri: string;
      resource: string;
      scope: string;
      access_mode: "sites" | "teams" | "all";
      selected: string;
      revision: number;
      revoked: number;
      active: number;
      expires_at: number;
      created_at: number;
      last_used_at: number | null;
      site_count: number;
      team_count: number;
      site_name: string | null;
      team_name: string | null;
    };
    const result = await store.db.all<Row>({
      sql: `WITH listing AS (
      SELECT g.id,g.client_id,c.name,g.redirect_uri,g.resource,g.scope,g.access_mode,g.revision,g.revoked_at IS NOT NULL AS revoked,min(g.expires_at,c.expires_at) AS expires_at,g.created_at,g.last_used_at,
      (${live} AND EXISTS(SELECT 1 ${reachable}) AND EXISTS(SELECT 1 FROM oauth_credentials a WHERE a.grant_id=g.id AND a.version=g.version AND a.kind IN ('access','refresh') AND a.consumed_by IS NULL AND a.expires_at>unixepoch())) AS active
      FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id
      WHERE g.user_id=? AND g.resource IN (?,?) AND (?='' OR g.resource=?) AND (?='' OR EXISTS(SELECT 1 ${reachable} AND m.team_id=?)) AND instr(lower(c.name),lower(?))>0 AND ${epoch}
      ), paged AS (SELECT * FROM listing WHERE (?='' OR active=?) ORDER BY created_at DESC,id LIMIT 51 OFFSET ?)
      SELECT p.*,
      CASE g.access_mode WHEN 'sites' THEN (SELECT json_group_array(site_id) FROM oauth_grant_sites WHERE grant_id=g.id) WHEN 'teams' THEN (SELECT json_group_array(team_id) FROM oauth_grant_teams WHERE grant_id=g.id) ELSE '[]' END AS selected,
      (SELECT count(*) ${reachable}) AS site_count,
      (SELECT count(DISTINCT m.team_id) ${reachable}) AS team_count,
      (SELECT s.name ${reachable} ORDER BY s.id LIMIT 1) AS site_name,
      (SELECT t.name FROM teams t WHERE t.id=(SELECT m.team_id ${reachable} ORDER BY m.team_id LIMIT 1)) AS team_name
      FROM paged p JOIN oauth_grants g ON g.id=p.id ORDER BY p.created_at DESC,p.id`,
      bindings: [
        user,
        issuer + "/mcp",
        issuer + "/api/v1",
        resourceType,
        issuer + (resourceType === "api" ? "/api/v1" : "/mcp"),
        team,
        team,
        q,
        store.epoch,
        issuer,
        status,
        Number(status === "active"),
        offset,
      ],
      tag: "oauth.v2.list",
    });
    return Response.json({
      url: issuer + "/mcp",
      next: result.results.length > 50 ? offset + 50 : null,
      grants: result.results
        .slice(0, 50)
        .map(({ client_id, redirect_uri, selected, access_mode, ...r }) => ({
          ...r,
          clientType: clientTypes.get(client_id) ?? "other",
          host: new URL(redirect_uri).host,
          access: { mode: access_mode, ids: JSON.parse(selected) },
        })),
    });
  }
  if (request.method !== "POST" || request.headers.get("origin") !== issuer)
    return error("access_denied", 403);
  const p = new URLSearchParams((await body(request)) ?? ""),
    mode = p.get("mode"),
    id = p.get("id");
  if (
    !unique(p) ||
    !id ||
    id.length > 120 ||
    (mode !== "grant" && mode !== "client")
  )
    return error();
  await store.db.run({
    sql: `UPDATE oauth_grants SET revoked_at=unixepoch(),revision=revision+1 WHERE user_id=? AND revoked_at IS NULL AND (id=? OR (?='client' AND client_id=(SELECT client_id FROM oauth_grants WHERE user_id=? AND id=?))) AND ${epoch}`,
    bindings: [user, id, mode, user, id, store.epoch, issuer],
    tag: "oauth.v2.revoke.grant",
  });
  return new Response(null, { status: 204 });
}

import type { DatabaseRuntime } from "@/lib/db";
import { repeatRefusedReads } from "@/lib/edge/runtime/d1-overload";

import { clientScopeCeilingSql, permitted, scope, validScopes } from "./scopes";

export type GrantAccessMode = "sites" | "teams" | "all";

/** Only constructed from a validated credential, never from tool arguments. */
export interface GrantAccessContext {
  grantId: string;
  userId: string;
  version: number;
  resource: string;
  /** Credential-specific business limit; independent of the OAuth protocol scope. */
  permissionCeiling: readonly string[];
}

export interface ResolvedGrantAccess {
  kind: "oauth";
  grantId: string;
  userId: string;
  teamId: string;
  siteIds: string[];
  scopes: string[];
}

type AccessRow = {
  team_id: string;
  id: string;
  role: string;
  system_role: string;
  scope: string;
  allowed_scope: string;
};

const fields = `s.id,m.team_id,m.role,u.system_role,g.scope,${clientScopeCeilingSql} AS allowed_scope`;
// Explicitly fail closed for invalid membership JSON. Never interpret an empty
// explicit OAuth selection as unrestricted access.
const membership =
  "CASE WHEN json_valid(m.site_ids_json) THEN m.site_ids_json ELSE 'null' END";
export const grantSiteAccess = `json_type(${membership})='array'
AND (json_array_length(${membership})=0
 OR EXISTS(SELECT 1 FROM json_each(${membership}) j WHERE j.type='text' AND j.value=s.id))
AND (
 g.access_mode='all'
 OR (g.access_mode='teams' AND EXISTS(SELECT 1 FROM oauth_grant_teams r WHERE r.grant_id=g.id AND r.team_id=m.team_id))
 OR (g.access_mode='sites' AND EXISTS(SELECT 1 FROM oauth_grant_sites r WHERE r.grant_id=g.id AND r.site_id=s.id AND r.team_id=m.team_id))
)`;
// Team grants survive an empty team, but explicit site grants never do.
export const grantTeamAccess = `json_type(${membership})='array'
AND (
 ((g.access_mode='all' OR (g.access_mode='teams' AND EXISTS(SELECT 1 FROM oauth_grant_teams r WHERE r.grant_id=g.id AND r.team_id=m.team_id)))
  AND json_array_length(${membership})=0)
 OR EXISTS(SELECT 1 FROM sites s WHERE s.team_id=m.team_id AND ${grantSiteAccess})
)`;
const liveBase = `FROM oauth_grants g
JOIN oauth_clients c ON c.id=g.client_id
JOIN users u ON u.id=g.user_id
JOIN team_members m ON m.user_id=u.id
WHERE g.id=? AND g.user_id=? AND g.version=? AND g.resource=?
AND g.revoked_at IS NULL AND g.expires_at>unixepoch()
AND c.disabled=0 AND c.expires_at>unixepoch()`;
const live =
  liveBase.replace(
    "WHERE g.id=?",
    "JOIN sites s ON s.team_id=m.team_id WHERE g.id=?",
  ) + ` AND ${grantSiteAccess}`;
const liveTeams = liveBase + ` AND ${grantTeamAccess}`;

function bindings(ctx: GrantAccessContext) {
  return [ctx.grantId, ctx.userId, ctx.version, ctx.resource];
}

function effectiveScopes(row: AccessRow, ceiling: readonly string[]) {
  if (
    !validScopes(row.scope) ||
    !validScopes(row.allowed_scope) ||
    !validScopes(ceiling.join(" "))
  )
    return [];
  const scopes = permitted(row.scope, row.role, row.system_role).filter(
    (s) => ceiling.includes(s) && row.allowed_scope.split(" ").includes(s),
  );
  return validScopes(scopes.join(" ")) ? scopes : [];
}

function pageSize(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw Error("invalid_page_limit");
  return limit;
}

function page<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return {
    items,
    next: rows.length > limit ? items[items.length - 1].id : null,
  };
}

/** Resolves user-owned grants against current target-team permissions. */
export class GrantAccessResolver {
  private readonly db: DatabaseRuntime;

  constructor(
    db: DatabaseRuntime,
    private readonly ctx: GrantAccessContext,
  ) {
    // Every statement of this class is a small read of the grant's access.
    this.db = repeatRefusedReads(db);
  }

  private async resolve(
    target: { type: "team" | "site"; id: string },
    required: readonly string[] = [scope],
  ): Promise<ResolvedGrantAccess | null> {
    if (!target.id || target.id.length > 120) return null;
    const condition =
      target.type === "team"
        ? "m.team_id=?"
        : "m.team_id=(SELECT team_id FROM sites WHERE id=?)";
    // Resolve the target membership once and start from the smallest selection.
    const { results } = await this.db.all<AccessRow>({
      sql: `WITH target AS MATERIALIZED (
 SELECT g.id AS grant_id,g.access_mode,g.scope,${clientScopeCeilingSql} AS allowed_scope,u.system_role,m.team_id,m.role,${membership} AS member_sites
 FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id
 JOIN users u ON u.id=g.user_id JOIN team_members m ON m.user_id=u.id
 WHERE g.id=? AND g.user_id=? AND g.version=? AND g.resource=?
 AND g.revoked_at IS NULL AND g.expires_at>unixepoch() AND c.disabled=0 AND c.expires_at>unixepoch()
 AND ${condition} AND json_type(${membership})='array'
 ), dynamic AS MATERIALIZED (
 SELECT * FROM target e WHERE e.access_mode='all' OR
 (e.access_mode='teams' AND EXISTS(SELECT 1 FROM oauth_grant_teams r WHERE r.grant_id=e.grant_id AND r.team_id=e.team_id))
 )
 SELECT s.id,e.team_id,e.role,e.system_role,e.scope,e.allowed_scope
 FROM target e CROSS JOIN oauth_grant_sites r ON r.grant_id=e.grant_id AND r.team_id=e.team_id
 CROSS JOIN sites s ON s.id=r.site_id AND s.team_id=e.team_id
 WHERE e.access_mode='sites' AND (json_array_length(e.member_sites)=0 OR EXISTS(SELECT 1 FROM json_each(e.member_sites) j WHERE j.type='text' AND j.value=s.id))
 UNION ALL
 SELECT s.id,e.team_id,e.role,e.system_role,e.scope,e.allowed_scope
 FROM dynamic e CROSS JOIN sites s ON s.team_id=e.team_id
 WHERE json_array_length(e.member_sites)=0
 UNION ALL
 SELECT DISTINCT s.id,e.team_id,e.role,e.system_role,e.scope,e.allowed_scope
 FROM dynamic e CROSS JOIN json_each(e.member_sites) j CROSS JOIN sites s ON s.id=j.value AND s.team_id=e.team_id
 WHERE json_array_length(e.member_sites)>0 AND j.type='text'
 UNION ALL
 SELECT '' AS id,e.team_id,e.role,e.system_role,e.scope,e.allowed_scope
 FROM dynamic e
 WHERE json_array_length(e.member_sites)=0 AND NOT EXISTS(SELECT 1 FROM sites s WHERE s.team_id=e.team_id)
 ORDER BY id`,
      bindings: [...bindings(this.ctx), target.id],
      tag: "oauth.v2.resolve",
    });
    const first = results[0];
    if (
      !first ||
      (target.type === "site" && !results.some((r) => r.id === target.id))
    )
      return null;
    const scopes = effectiveScopes(first, this.ctx.permissionCeiling);
    if (!scopes.includes(scope) || required.some((s) => !scopes.includes(s)))
      return null;
    return {
      kind: "oauth",
      grantId: this.ctx.grantId,
      userId: this.ctx.userId,
      teamId: first.team_id,
      siteIds: results.map((r) => r.id).filter(Boolean),
      scopes,
    };
  }

  resolveSite(id: string, required?: readonly string[]) {
    return this.resolve({ type: "site", id }, required);
  }
  resolveTeam(id: string, required?: readonly string[]) {
    return this.resolve({ type: "team", id }, required);
  }

  /**
   * A site-restricted grant can resolve its containing team, but must never
   * authorize creation of new sites or other team-wide mutations.
   * Re-check the live grant, client ceiling, membership and current role.
   */
  async resolveWholeTeam(
    id: string,
    required: readonly string[] = [scope],
  ): Promise<ResolvedGrantAccess | null> {
    if (!id || id.length > 120) return null;
    const row = await this.db.first<AccessRow>({
      sql: `SELECT m.team_id AS id,m.team_id,m.role,u.system_role,g.scope,${clientScopeCeilingSql} AS allowed_scope
        ${liveBase}
        AND m.team_id=? AND m.role IN ('owner','admin')
        AND json_type(${membership})='array' AND json_array_length(${membership})=0
        AND (g.access_mode='all' OR (g.access_mode='teams' AND EXISTS(
          SELECT 1 FROM oauth_grant_teams r WHERE r.grant_id=g.id AND r.team_id=m.team_id
        ))) LIMIT 1`,
      bindings: [...bindings(this.ctx), id],
      tag: "oauth.v2.resolve_whole_team",
    });
    if (!row) return null;
    const scopes = effectiveScopes(row, this.ctx.permissionCeiling);
    if (!scopes.includes(scope) || required.some((s) => !scopes.includes(s)))
      return null;
    // Empty siteIds here is the explicit, checked whole-team sentinel used by
    // the shared application service. Never derive it from resolveTeam().
    return {
      kind: "oauth",
      grantId: this.ctx.grantId,
      userId: this.ctx.userId,
      teamId: id,
      siteIds: [],
      scopes,
    };
  }

  async canReadSystem() {
    const row = await this.db.first<AccessRow>({
      sql: `SELECT m.team_id AS id,m.team_id,m.role,u.system_role,g.scope,${clientScopeCeilingSql} AS allowed_scope ${liveTeams} AND u.system_role='admin' LIMIT 1`,
      bindings: bindings(this.ctx),
      tag: "oauth.v2.system",
    });
    return (
      !!row &&
      effectiveScopes(row, this.ctx.permissionCeiling).includes("system:read")
    );
  }

  async listSites({
    after = "",
    limit = 50,
    teamId = "",
    search = "",
  }: {
    after?: string;
    limit?: number;
    teamId?: string;
    search?: string;
  } = {}) {
    limit = pageSize(limit);
    const { results } = await this.db.all<
      AccessRow & { name: string; domain: string }
    >({
      sql: `SELECT ${fields},s.name,s.domain ${live} AND s.id>? AND (?='' OR m.team_id=?) AND instr(lower(s.name||' '||s.domain),lower(?))>0 ORDER BY s.id LIMIT ?`,
      bindings: [
        ...bindings(this.ctx),
        after,
        teamId,
        teamId,
        search,
        limit + 1,
      ],
      tag: "oauth.v2.discover.sites",
    });
    // Invalid token/grant scope fails closed; no data from an invalid ceiling.
    if (!validScopes(this.ctx.permissionCeiling.join(" ")))
      return { items: [], next: null };
    const result = page(results, limit);
    return {
      ...result,
      items: result.items.flatMap((row) => {
        const scopes = effectiveScopes(row, this.ctx.permissionCeiling);
        return scopes.includes(scope)
          ? [
              {
                id: row.id,
                teamId: row.team_id,
                name: row.name,
                domain: row.domain,
                scopes,
              },
            ]
          : [];
      }),
    };
  }

  async listTeams({
    after = "",
    limit = 50,
    search = "",
  }: { after?: string; limit?: number; search?: string } = {}) {
    limit = pageSize(limit);
    const { results } = await this.db.all<AccessRow & { name: string }>({
      sql: `SELECT DISTINCT m.team_id AS id,m.team_id,m.role,u.system_role,g.scope,${clientScopeCeilingSql} AS allowed_scope,(SELECT name FROM teams WHERE id=m.team_id) AS name ${liveTeams} AND m.team_id>? AND instr(lower((SELECT name FROM teams WHERE id=m.team_id)),lower(?))>0 ORDER BY m.team_id LIMIT ?`,
      bindings: [...bindings(this.ctx), after, search, limit + 1],
      tag: "oauth.v2.discover.teams",
    });
    if (!validScopes(this.ctx.permissionCeiling.join(" ")))
      return { items: [], next: null };
    const result = page(results, limit);
    return {
      ...result,
      items: result.items.flatMap((row) => {
        const scopes = effectiveScopes(row, this.ctx.permissionCeiling);
        return scopes.includes(scope)
          ? [{ id: row.id, name: row.name, scopes }]
          : [];
      }),
    };
  }
}

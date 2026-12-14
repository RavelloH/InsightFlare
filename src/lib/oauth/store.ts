import type { DatabaseRuntime } from "@/lib/db";

import { currentBinding } from "./cimd";
import {
  type Binding,
  digest,
  type Exchange,
  type ExchangeStore,
  opaque,
} from "./core";
import { permitted } from "./scopes";

// All lookups are primary reads (the default D1 binding, no replica sessions).
// Missing grant sites never translate to the legacy unrestricted [].
const live = `FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id
 JOIN users u ON u.id=g.user_id
 JOIN team_members m ON m.team_id=g.team_id AND m.user_id=u.id
 WHERE g.revoked_at IS NULL AND g.expires_at>unixepoch()
 AND c.disabled=0 AND c.expires_at>unixepoch()`;
// Start with the smallest authoritative set. A correlated IN over the
// whole team otherwise rebuilds the same ID list for every outer site.
const sites = `FROM (
 SELECT s.id FROM oauth_grant_sites r CROSS JOIN sites s ON s.id=r.site_id
 WHERE g.dynamic_team=0 AND r.grant_id=g.id AND s.team_id=g.team_id
 AND json_type(m.site_ids_json)='array' AND json_array_length(m.site_ids_json)=0
 UNION ALL
 SELECT s.id FROM sites s WHERE g.dynamic_team=1 AND s.team_id=g.team_id
 AND json_type(m.site_ids_json)='array' AND json_array_length(m.site_ids_json)=0
 UNION ALL
 SELECT DISTINCT s.id FROM json_each(m.site_ids_json) a CROSS JOIN sites s ON s.id=a.value
 WHERE json_type(m.site_ids_json)='array' AND a.type='text' AND s.team_id=g.team_id
 AND (g.dynamic_team=1 OR EXISTS(SELECT 1 FROM oauth_grant_sites r WHERE r.grant_id=g.id AND r.site_id=s.id))
 ) s`;
const credential = `t.grant_id=g.id AND t.version=g.version AND t.expires_at>unixepoch()
 AND t.attempts<5 AND EXISTS(SELECT 1 ${sites})`;

export class OAuthStore implements ExchangeStore {
  constructor(
    readonly db: DatabaseRuntime,
    readonly epoch = "",
  ) {}
  async lookup(input: Exchange) {
    return this.db.first<Binding>({
      sql: `SELECT g.id AS grant_id,g.version,g.scope,g.resource,g.redirect_uri,t.challenge,t.issued_scope,g.role,g.system_role,g.allow_refresh,g.allowed_scope
 FROM oauth_credentials t JOIN (SELECT g.*,m.role,u.system_role,c.allow_refresh,c.allowed_scope ${live} AND g.client_id=? AND EXISTS(SELECT 1 ${sites})) g ON g.id=t.grant_id
 WHERE t.hash=? AND t.kind=? AND t.version=g.version AND t.expires_at>unixepoch() AND t.attempts<5`,
      bindings: [input.clientId, digest(input.token), input.kind],
    });
  }
  async failedVerifier(input: Exchange) {
    await this.db.run({
      sql: "UPDATE oauth_credentials SET attempts=attempts+1 WHERE hash=? AND kind='code' AND consumed_by IS NULL AND attempts<5",
      bindings: [digest(input.token)],
    });
  }
  async consume(
    input: Exchange,
    binding: Binding,
    accessHash: string,
    refreshHash: string,
    issuedScope: string,
  ) {
    const hash = digest(input.token),
      stamp = opaque();
    const statements = [
      {
        sql: `UPDATE oauth_credentials AS t SET consumed_by=?
 WHERE hash=? AND kind=? AND consumed_by IS NULL AND challenge IS ?
 AND EXISTS(SELECT 1 ${live} AND ${credential} AND g.id=? AND g.version=?
 AND m.role=? AND u.system_role=? AND c.allow_refresh=? AND c.allowed_scope=? AND g.client_id=? AND g.scope=? AND g.resource=? AND g.redirect_uri=?)`,
        bindings: [
          stamp,
          hash,
          input.kind,
          binding.challenge,
          binding.grant_id,
          binding.version,
          binding.role,
          binding.system_role,
          binding.allow_refresh,
          binding.allowed_scope,
          input.clientId,
          binding.scope,
          binding.resource,
          binding.redirect_uri,
        ],
      },
    ];
    for (const [kind, value, ttl] of [
      ["access", accessHash, 3600],
      ["refresh", refreshHash, 2592000],
    ] as const) {
      if (kind === "refresh" && !binding.allow_refresh) continue;
      statements.push({
        sql: `INSERT INTO oauth_credentials(hash,grant_id,version,kind,issued_scope,expires_at,purge_at)
 SELECT ?,g.id,g.version,?,?,min(unixepoch()+?,g.expires_at,c.expires_at),
 CASE WHEN ?='access' THEN unixepoch()+3600 ELSE g.expires_at END
 FROM oauth_credentials t JOIN oauth_grants g ON t.grant_id=g.id JOIN oauth_clients c ON c.id=g.client_id
 WHERE t.hash=? AND t.consumed_by=?
 RETURNING expires_at-unixepoch() AS ttl`,
        bindings: [value, kind, issuedScope, ttl, kind, hash, stamp],
      });
    }
    // A valid replay, including a concurrent loser, invalidates descendants.
    statements.push({
      sql: `UPDATE oauth_grants SET revoked_at=unixepoch() WHERE id=? AND client_id=? AND revoked_at IS NULL
 AND EXISTS(SELECT 1 FROM oauth_credentials WHERE hash=? AND grant_id=oauth_grants.id AND consumed_by<>?)`,
      bindings: [binding.grant_id, input.clientId, hash, stamp],
    });
    const results = await this.db.batch(statements);
    return Number(
      (results[1]?.results[0] as { ttl: number } | undefined)?.ttl ?? 0,
    );
  }
  async authenticate(token: string, resource: string) {
    const row = await this.db.first<{
      id: string;
      user_id: string;
      team_id: string;
      scope: string;
      last_used_at: number | null;
      ids: string;
      client_id: string;
      redirects: string;
      cimd_revision: number;
      cimd_binding: string | null;
      issued_scope: string;
      allowed_scope: string;
      role: string;
      system_role: string;
    }>({
      sql: `SELECT g.id,g.client_id,c.redirects,c.cimd_revision,c.cimd_binding,g.user_id,g.team_id,g.scope,c.allowed_scope,(SELECT issued_scope FROM oauth_credentials WHERE hash=?) AS issued_scope,m.role,u.system_role,g.last_used_at,(SELECT json_group_array(s.id) ${sites}) AS ids
 ${live} AND g.resource=? AND EXISTS(SELECT 1 FROM oauth_credentials t WHERE t.hash=? AND t.kind='access' AND ${credential})
 AND g.id=(SELECT grant_id FROM oauth_credentials WHERE hash=?)`,
      bindings: [digest(token), resource, digest(token), digest(token)],
    });
    if (!row || !currentBinding(row)) return null;
    const ids = JSON.parse(row.ids) as string[];
    const scopes = permitted(row.scope, row.role, row.system_role).filter(
      (s) =>
        row.issued_scope?.split(" ").includes(s) &&
        row.allowed_scope.split(" ").includes(s),
    );
    if (!ids.length || !scopes.includes("analytics:read")) return null;
    if (!row.last_used_at || row.last_used_at <= Date.now() / 1000 - 300) {
      await this.db.run({
        sql: "UPDATE oauth_grants SET last_used_at=unixepoch() WHERE id=? AND (last_used_at IS NULL OR last_used_at<=unixepoch()-300)",
        bindings: [row.id],
      });
    }
    return {
      kind: "oauth" as const,
      grantId: row.id,
      userId: row.user_id,
      teamId: row.team_id,
      scopes,
      siteIds: ids,
    };
  }
  async revoke(clientId: string, token: string) {
    await this.db.run({
      sql: "UPDATE oauth_grants SET revoked_at=unixepoch() WHERE client_id=? AND id=(SELECT grant_id FROM oauth_credentials WHERE hash=? AND kind IN ('access','refresh')) AND revoked_at IS NULL",
      bindings: [clientId, digest(token)],
    });
  }
}

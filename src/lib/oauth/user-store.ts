import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";
import {
  repeatRefusedReads,
  writeLastUsed,
} from "@/lib/edge/runtime/d1-overload";

import { currentBinding } from "./cimd";
import {
  type Binding,
  digest,
  type Exchange,
  type ExchangeStore,
  opaque,
} from "./core";
import {
  type GrantAccessContext,
  type GrantAccessMode,
  GrantAccessResolver,
  grantTeamAccess,
} from "./grant-access";
import {
  clientScopeCeilingSql,
  scope,
  supported,
  validProtocolScopes,
  validScopes,
} from "./scopes";

type UserBinding = Binding & {
  role: null;
  authorization_model: "legacy" | "dynamic";
  permission_ceiling: string | null;
  allowed_scope: string;
  revision: number;
  client_id: string;
  redirects: string;
  cimd_revision: number;
  cimd_binding: string | null;
  user_id: string;
  access_mode: GrantAccessMode;
  last_used_at: number | null;
};

export interface UserOAuthIdentity extends GrantAccessContext {
  kind: "oauth-user";
  scopes: readonly string[];
  protocolScopes: readonly string[];
  authorizationModel: "legacy" | "dynamic";
  accessMode: GrantAccessMode;
  grantRevision?: number;
}

const live = `FROM oauth_grants g
JOIN oauth_clients c ON c.id=g.client_id
JOIN users u ON u.id=g.user_id
WHERE g.revoked_at IS NULL AND g.expires_at>unixepoch()
AND c.disabled=0 AND c.expires_at>unixepoch()
AND EXISTS(SELECT 1 FROM configs WHERE config_key='instance'
 AND json_extract(value_json,'$.epoch')=?
 AND g.resource=json_extract(value_json,'$.publicOrigin')||'/mcp')
AND (g.authorization_model='dynamic' OR EXISTS(SELECT 1 FROM team_members m WHERE m.user_id=g.user_id AND ${grantTeamAccess}))`;

const credential =
  "t.grant_id=g.id AND t.version=g.version AND t.expires_at>unixepoch() AND t.attempts<5";
const selection =
  "g.id AS grant_id,g.version,g.revision,g.user_id,g.access_mode,g.scope,g.resource,g.redirect_uri,t.challenge,t.issued_scope,t.permission_ceiling,g.authorization_model,NULL AS role,g.system_role,g.allow_refresh,g.allowed_scope,g.scope_ceiling,g.client_id,g.redirects,g.cimd_revision,g.cimd_binding,g.last_used_at";

function isValidBinding(row: UserBinding | null): row is UserBinding {
  return (
    !!row &&
    currentBinding(row) &&
    validScopes(row.scope) &&
    validScopes(row.scope_ceiling) &&
    (row.authorization_model === "legacy" ||
      row.authorization_model === "dynamic") &&
    (row.permission_ceiling === null || validScopes(row.permission_ceiling)) &&
    (row.issued_scope === null
      ? row.authorization_model === "legacy"
      : row.authorization_model === "dynamic"
        ? validProtocolScopes(row.issued_scope)
        : validScopes(row.issued_scope))
  );
}

/** V2 token store. Activated with the user-owned grant migration, never against legacy schema. */
export class UserOAuthStore implements ExchangeStore {
  constructor(
    readonly db: DatabaseRuntime,
    readonly epoch: string,
  ) {}

  async lookup(input: Exchange) {
    const row = await this.db.first<UserBinding>({
      sql: `SELECT ${selection} FROM oauth_credentials t JOIN (SELECT g.*,c.redirects,c.cimd_revision,c.cimd_binding,c.allow_refresh,c.allowed_scope,${clientScopeCeilingSql} AS scope_ceiling,u.system_role ${live} AND g.client_id=?) g ON g.id=t.grant_id
 WHERE t.hash=? AND t.kind=? AND t.version=g.version AND t.expires_at>unixepoch() AND t.attempts<5`,
      bindings: [this.epoch, input.clientId, digest(input.token), input.kind],
      tag: "oauth.v2.lookup",
    });
    if (
      !isValidBinding(row) ||
      (input.kind === "refresh" && row.issued_scope === null)
    )
      return null;
    return row;
  }

  async failedVerifier(input: Exchange) {
    await this.db.run({
      sql: `UPDATE oauth_credentials AS t SET attempts=attempts+1 WHERE hash=? AND kind='code' AND consumed_by IS NULL AND attempts<5
 AND EXISTS(SELECT 1 ${live} AND ${credential} AND g.client_id=?)`,
      bindings: [digest(input.token), this.epoch, input.clientId],
      tag: "oauth.v2.verifier",
    });
  }

  async consume(
    input: Exchange,
    binding: Binding,
    accessHash: string,
    refreshHash: string,
    issuedScope: string,
    permissionCeiling: string | null = null,
  ) {
    if (binding.role !== null || !("revision" in binding)) return 0;
    const snapshot = binding as UserBinding;
    const hash = digest(input.token),
      stamp = opaque();
    const statements: DatabaseStatement[] = [
      {
        sql: `UPDATE oauth_credentials AS t SET consumed_by=?
 WHERE hash=? AND kind=? AND consumed_by IS NULL AND challenge IS ? AND issued_scope IS ? AND permission_ceiling IS ?
 AND EXISTS(SELECT 1 ${live} AND ${credential}
 AND g.id=? AND g.version=? AND g.revision=? AND g.user_id=? AND g.client_id=?
 AND u.system_role=? AND c.allow_refresh=? AND c.allowed_scope=?
 AND c.redirects=? AND c.cimd_revision=? AND c.cimd_binding IS ?
 AND g.scope=? AND g.resource=? AND g.redirect_uri=? AND g.authorization_model=?)`,
        bindings: [
          stamp,
          hash,
          input.kind,
          snapshot.challenge,
          snapshot.issued_scope,
          snapshot.permission_ceiling,
          this.epoch,
          snapshot.grant_id,
          snapshot.version,
          snapshot.revision,
          snapshot.user_id,
          input.clientId,
          snapshot.system_role,
          snapshot.allow_refresh,
          snapshot.allowed_scope,
          snapshot.redirects,
          snapshot.cimd_revision,
          snapshot.cimd_binding,
          snapshot.scope,
          snapshot.resource,
          snapshot.redirect_uri,
          snapshot.authorization_model,
        ],
        tag: "oauth.v2.consume",
      },
    ];
    for (const [kind, value, ttl] of [
      ["access", accessHash, 3600],
      ["refresh", refreshHash, 2592000],
    ] as const) {
      if (kind === "refresh" && !snapshot.allow_refresh) continue;
      statements.push({
        sql: `INSERT INTO oauth_credentials(hash,grant_id,version,kind,issued_scope,permission_ceiling,expires_at,purge_at)
 SELECT ?,g.id,g.version,?,?,?,min(unixepoch()+?,g.expires_at,c.expires_at),
 CASE WHEN ?='access' THEN unixepoch()+3600 ELSE g.expires_at END
 FROM oauth_credentials t JOIN oauth_grants g ON t.grant_id=g.id JOIN oauth_clients c ON c.id=g.client_id
 WHERE t.hash=? AND t.consumed_by=?
 RETURNING expires_at-unixepoch() AS ttl`,
        bindings: [
          value,
          kind,
          issuedScope,
          permissionCeiling,
          ttl,
          kind,
          hash,
          stamp,
        ],
        tag: "oauth.v2.issue",
      });
    }
    // Only a replay of a credential in the current token family revokes it.
    statements.push({
      sql: `UPDATE oauth_grants SET revoked_at=unixepoch() WHERE id=? AND client_id=? AND version=? AND revoked_at IS NULL
 AND EXISTS(SELECT 1 FROM oauth_credentials WHERE hash=? AND grant_id=oauth_grants.id AND version=oauth_grants.version AND consumed_by<>?)`,
      bindings: [
        snapshot.grant_id,
        input.clientId,
        snapshot.version,
        hash,
        stamp,
      ],
      tag: "oauth.v2.replay",
    });
    const results = await this.db.batch(statements);
    return Number(
      (results[1]?.results[0] as { ttl: number } | undefined)?.ttl ?? 0,
    );
  }

  async authenticate(
    token: string,
    resource: string,
  ): Promise<UserOAuthIdentity | null> {
    const row = await repeatRefusedReads(this.db).first<UserBinding>({
      sql: `SELECT ${selection}
 FROM oauth_credentials t JOIN (SELECT g.*,c.redirects,c.cimd_revision,c.cimd_binding,c.allow_refresh,c.allowed_scope,${clientScopeCeilingSql} AS scope_ceiling,u.system_role ${live} AND g.resource=?) g ON g.id=t.grant_id
 WHERE t.hash=? AND t.kind='access' AND t.consumed_by IS NULL AND t.version=g.version AND t.expires_at>unixepoch() AND t.attempts<5`,
      bindings: [this.epoch, resource, digest(token)],
      tag: "oauth.v2.authenticate",
    });
    if (!isValidBinding(row) || !row.issued_scope) return null;
    const protocolScopes = row.issued_scope.split(" ");
    // Explicit credential restrictions are independent of the dynamic grant's
    // protocol scope. Legacy grants retain their original issued-scope ceiling.
    const permissionCeiling =
      row.authorization_model === "dynamic"
        ? (row.permission_ceiling?.split(" ") ?? supported)
        : protocolScopes;
    const scopes = row.scope
      .split(" ")
      .filter(
        (s) =>
          permissionCeiling.includes(s) &&
          row.scope_ceiling.split(" ").includes(s) &&
          (s !== "system:read" || row.system_role === "admin"),
      );
    if (!scopes.includes(scope) || !validScopes(scopes.join(" "))) return null;
    if (!row.last_used_at || row.last_used_at <= Date.now() / 1000 - 300)
      await writeLastUsed(() =>
        this.db.run({
          sql: "UPDATE oauth_grants SET last_used_at=unixepoch() WHERE id=? AND version=? AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at<=unixepoch()-300)",
          bindings: [row.grant_id, row.version],
          tag: "oauth.v2.touch",
        }),
      );
    return {
      kind: "oauth-user",
      grantId: row.grant_id,
      userId: row.user_id,
      version: row.version,
      resource: row.resource,
      permissionCeiling,
      protocolScopes,
      authorizationModel: row.authorization_model,
      scopes,
      accessMode: row.access_mode,
      grantRevision: row.revision,
    };
  }

  resolver(identity: UserOAuthIdentity) {
    return new GrantAccessResolver(this.db, identity);
  }

  async revoke(clientId: string, token: string) {
    await this.db.run({
      sql: `UPDATE oauth_grants SET revoked_at=unixepoch() WHERE client_id=? AND revoked_at IS NULL
 AND EXISTS(SELECT 1 FROM oauth_credentials t WHERE t.hash=? AND t.grant_id=oauth_grants.id AND t.version=oauth_grants.version AND t.kind IN ('access','refresh'))`,
      bindings: [clientId, digest(token)],
      tag: "oauth.v2.revoke",
    });
  }
}

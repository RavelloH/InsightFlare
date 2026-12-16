import { z } from "zod";

import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";

import { currentBinding } from "./cimd";
import { oauthClientType } from "./client-presentation";
import { challengePattern, digest, opaque } from "./core";
import { registered } from "./http";
import {
  clientScopeCeilingSql,
  connectionScope,
  permitted,
  supported,
  validScopeRequest,
  validScopes,
} from "./scopes";

const ids = z
  .array(z.string().min(1).max(120))
  .max(100)
  .refine((v) => new Set(v).size === v.length);
export const accessSelection = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("sites"),
    ids: ids.refine((v) => v.length > 0),
  }),
  z.strictObject({
    mode: z.literal("teams"),
    ids: ids.refine((v) => v.length > 0),
  }),
  z.strictObject({
    mode: z.literal("all"),
    ids: ids.refine((v) => v.length === 0),
  }),
]);
export const grantSelection = z.strictObject({
  access: accessSelection,
  scope: z.string().max(512).refine(validScopes),
});
export type GrantSelection = z.infer<typeof grantSelection>;
const editAccessSelection = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("sites"), ids }),
  z.strictObject({ mode: z.literal("teams"), ids }),
  z.strictObject({
    mode: z.literal("all"),
    ids: ids.refine((v) => v.length === 0),
  }),
]);
export const grantEdit = grantSelection.extend({
  access: editAccessSelection,
  id: z.string().min(1).max(120),
  revision: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER - 1),
  confirmExpansion: z.boolean().default(false),
});

const pendingSchema = z.object({
  requested: z.string().refine(validScopeRequest),
  redirect: z.string(),
  resource: z.string(),
  challenge: z.string().regex(challengePattern),
  state: z.string().nullable(),
});
type Pending = z.infer<typeof pendingSchema>;
type Client = {
  client_id: string;
  registration: string;
  redirects: string;
  allowed_scope: string;
  scope_ceiling: string;
  allow_refresh: number;
  cimd_binding: string | null;
  cimd_revision: number;
};
type ConsentRow = Client & { request_json: string };
const clientFields = `c.id AS client_id,c.registration,c.redirects,c.allowed_scope,${clientScopeCeilingSql} AS scope_ceiling,c.allow_refresh,c.cimd_binding,c.cimd_revision`;
const epochGuard =
  "EXISTS(SELECT 1 FROM configs WHERE config_key='instance' AND json_extract(value_json,'$.epoch')=? AND json_extract(value_json,'$.publicOrigin')=?)";
const memberJson =
  "CASE WHEN json_valid(m.site_ids_json) THEN m.site_ids_json ELSE 'null' END";
const eligible = `FROM team_members m LEFT JOIN sites s ON s.team_id=m.team_id
WHERE m.user_id=? AND json_type(${memberJson})='array'
AND (json_array_length(${memberJson})=0 OR EXISTS(SELECT 1 FROM json_each(${memberJson}) j WHERE j.type='text' AND j.value=s.id))`;
const selectedSql = `SELECT s.id,m.team_id,m.role ${eligible}
AND (?='all' OR (?='sites' AND s.id IS NOT NULL AND s.id IN(SELECT value FROM json_each(?))) OR (?='teams' AND m.team_id IN(SELECT value FROM json_each(?))))`;
function selectionBindings(user: string, s: GrantSelection) {
  const json = JSON.stringify(s.access.ids);
  return [user, s.access.mode, s.access.mode, json, s.access.mode, json];
}
function validateSelection(
  user: string,
  s: GrantSelection,
  checkRoles = true,
  allowEmpty = false,
) {
  const elevated = s.scope
    .split(" ")
    .some((k) => !permitted(k, "member", "admin").includes(k));
  return {
    sql: `WITH chosen AS (${selectedSql}) SELECT 1 WHERE (EXISTS(SELECT 1 FROM chosen) OR (?=1 AND ?=0 AND ?<>'all'))
AND (?='all' OR (?='sites' AND (SELECT count(*) FROM chosen)=?) OR (?='teams' AND (SELECT count(DISTINCT team_id) FROM chosen)=?))
AND (?=0 OR EXISTS(SELECT 1 FROM chosen WHERE role IN ('owner','admin')))
AND (?=0 OR EXISTS(SELECT 1 FROM users WHERE id=? AND system_role='admin'))`,
    bindings: [
      ...selectionBindings(user, s),
      Number(allowEmpty),
      s.access.ids.length,
      s.access.mode,
      s.access.mode,
      s.access.mode,
      s.access.ids.length,
      s.access.mode,
      s.access.ids.length,
      Number(checkRoles && elevated),
      Number(checkRoles && s.scope.split(" ").includes("system:read")),
      user,
    ],
  };
}
function scopeAllowed(selection: string, ceiling: string) {
  return (
    validScopes(ceiling) &&
    selection.split(" ").every((s) => ceiling.split(" ").includes(s))
  );
}
function checkedClient(c: Client, redirect: string) {
  try {
    return currentBinding(c) && registered(redirect, JSON.parse(c.redirects));
  } catch {
    return false;
  }
}
const clientGuard =
  "c.registration=? AND c.redirects=? AND c.allowed_scope=? AND c.allow_refresh=? AND c.cimd_revision=? AND c.cimd_binding IS ? AND c.disabled=0 AND c.expires_at>unixepoch()";
const clientBindings = (c: Client) => [
  c.registration,
  c.redirects,
  c.allowed_scope,
  c.allow_refresh,
  c.cimd_revision,
  c.cimd_binding,
];
function selectionWrites(
  user: string,
  s: GrantSelection,
  guard: string,
  guardBindings: readonly (string | number)[],
): DatabaseStatement[] {
  return [
    {
      sql:
        "DELETE FROM oauth_grant_sites WHERE grant_id IN (SELECT g.id FROM oauth_grants g WHERE " +
        guard +
        ")",
      bindings: guardBindings,
    },
    {
      sql:
        "DELETE FROM oauth_grant_teams WHERE grant_id IN (SELECT g.id FROM oauth_grants g WHERE " +
        guard +
        ")",
      bindings: guardBindings,
    },
    {
      sql: `INSERT INTO oauth_grant_sites(grant_id,site_id,team_id) SELECT g.id,v.id,v.team_id FROM oauth_grants g JOIN (${selectedSql}) v WHERE ${guard} AND g.access_mode='sites'`,
      bindings: [...selectionBindings(user, s), ...guardBindings],
    },
    {
      sql: `INSERT INTO oauth_grant_teams(grant_id,team_id) SELECT DISTINCT g.id,v.team_id FROM oauth_grants g JOIN (${selectedSql}) v WHERE ${guard} AND g.access_mode='teams'`,
      bindings: [...selectionBindings(user, s), ...guardBindings],
    },
  ];
}

export class UserGrantService {
  constructor(
    readonly db: DatabaseRuntime,
    readonly issuer: string,
    readonly epoch: string,
  ) {}
  private resourceAllowed(resource: string) {
    return resource === this.issuer + "/mcp";
  }

  async consentDetails(user: string, sessionHash: string, handle: string) {
    if (!challengePattern.test(handle)) return null;
    const row = await this.db.first<ConsentRow & { name: string }>({
      sql: `SELECT p.request_json,c.name,${clientFields} FROM oauth_consents p JOIN oauth_clients c ON c.id=p.client_id WHERE p.hash=? AND p.user_id=? AND p.session_hash=? AND p.expires_at>unixepoch() AND p.decision_id IS NULL AND c.disabled=0 AND c.expires_at>unixepoch() AND ${epochGuard}`,
      bindings: [digest(handle), user, sessionHash, this.epoch, this.issuer],
    });
    if (!row) return null;
    try {
      const p = pendingSchema.parse(JSON.parse(row.request_json));
      if (!this.resourceAllowed(p.resource) || !checkedClient(row, p.redirect))
        return null;
      // Do not return state, PKCE challenge, request JSON or full callback URL.
      const allowedScopes = row.scope_ceiling
        .split(" ")
        .filter((s) => supported.includes(s));
      return {
        clientId: row.client_id,
        name: row.name,
        host: new URL(p.redirect).host,
        resource: p.resource,
        allowedScopes,
        requestedScopes: supported.filter((s) =>
          p.requested.split(" ").includes(s),
        ),
      };
    } catch {
      return null;
    }
  }

  async grantDetails(user: string, id: string) {
    if (!id || id.length > 120) return null;
    const row = await this.db.first<
      Client & {
        id: string;
        name: string;
        resource: string;
        redirect_uri: string;
        scope: string;
        access_mode: "sites" | "teams" | "all";
        authorization_model: "legacy" | "dynamic";
        revision: number;
        revoked_at: number | null;
        expires_at: number;
        created_at: number;
        last_used_at: number | null;
        client_active: number;
        selected: string;
      }
    >({
      sql: `SELECT g.id,c.name,${clientFields},g.resource,g.redirect_uri,g.scope,g.access_mode,g.authorization_model,g.revision,g.revoked_at,min(g.expires_at,c.expires_at) AS expires_at,g.created_at,g.last_used_at,(c.disabled=0 AND c.expires_at>unixepoch()) AS client_active,
CASE g.access_mode WHEN 'sites' THEN (SELECT json_group_array(site_id) FROM oauth_grant_sites WHERE grant_id=g.id) WHEN 'teams' THEN (SELECT json_group_array(team_id) FROM oauth_grant_teams WHERE grant_id=g.id) ELSE '[]' END AS selected FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id WHERE g.id=? AND g.user_id=? AND ${epochGuard}`,
      bindings: [id, user, this.epoch, this.issuer],
    });
    if (!row || !this.resourceAllowed(row.resource)) return null;
    try {
      return {
        id: row.id,
        clientId: row.client_id,
        clientType: oauthClientType(row.client_id, row.redirect_uri, row.name),
        name: row.name,
        host: new URL(row.redirect_uri).host,
        resource: row.resource,
        scope: row.scope,
        authorizationModel: row.authorization_model,
        access: {
          mode: row.access_mode,
          ids: JSON.parse(row.selected) as string[],
        },
        revision: row.revision,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
        expiresAt: row.expires_at,
        editable:
          !row.revoked_at &&
          row.expires_at > Date.now() / 1000 &&
          !!row.client_active &&
          checkedClient(row, row.redirect_uri),
        allowedScopes: row.scope_ceiling
          .split(" ")
          .filter((s) => supported.includes(s)),
      };
    } catch {
      return null;
    }
  }

  async choices(
    user: string,
    kind: "sites" | "teams",
    after: string,
    search: string,
  ) {
    if (after.length > 120 || search.length > 96)
      return { items: [], next: null };
    const fields =
      kind === "sites"
        ? "s.id,s.name,s.domain,s.team_id AS teamId,t.name AS team,m.role"
        : "DISTINCT t.id,t.name,m.role";
    const id = kind === "sites" ? "s.id" : "t.id";
    const filter =
      kind === "sites" ? "s.name||' '||s.domain||' '||t.name" : "t.name";
    const from = eligible.replace(
      "LEFT JOIN sites s ON s.team_id=m.team_id",
      "LEFT JOIN sites s ON s.team_id=m.team_id JOIN teams t ON t.id=m.team_id",
    );
    const rows = await this.db.all<{
      id: string;
      name: string;
      role: string;
      domain?: string;
      teamId?: string;
      team?: string;
    }>({
      sql: `SELECT ${fields} ${from} AND ${id}>? AND instr(lower(${filter}),lower(?))>0 ORDER BY ${id} LIMIT 51`,
      bindings: [user, after, search],
    });
    const items = rows.results.slice(0, 50);
    return {
      items,
      next: rows.results.length > 50 ? items[items.length - 1].id : null,
    };
  }

  async consent(
    user: string,
    sessionHash: string,
    handle: string,
    selection: GrantSelection | null,
  ) {
    if (!challengePattern.test(handle)) return null;
    const hash = digest(handle);
    const row = await this.db.first<ConsentRow>({
      sql: `SELECT p.request_json,${clientFields} FROM oauth_consents p JOIN oauth_clients c ON c.id=p.client_id WHERE p.hash=? AND p.user_id=? AND p.session_hash=? AND p.expires_at>unixepoch() AND p.decision_id IS NULL AND c.disabled=0 AND c.expires_at>unixepoch()`,
      bindings: [hash, user, sessionHash],
    });
    if (!row) return null;
    let pending: Pending;
    try {
      pending = pendingSchema.parse(JSON.parse(row.request_json));
    } catch {
      return null;
    }
    if (
      !this.resourceAllowed(pending.resource) ||
      !checkedClient(row, pending.redirect)
    )
      return null;
    if (selection) {
      const checked = grantSelection.safeParse(selection);
      if (!checked.success || !scopeAllowed(selection.scope, row.scope_ceiling))
        return null;
    }
    const decision = opaque(),
      code = opaque();
    const check = selection ? validateSelection(user, selection) : null;
    const statements: DatabaseStatement[] = [
      {
        sql: `UPDATE oauth_consents SET decision_id=? WHERE hash=? AND user_id=? AND session_hash=? AND request_json=? AND client_id=? AND expires_at>unixepoch() AND decision_id IS NULL AND ${epochGuard} AND EXISTS(SELECT 1 FROM oauth_clients c WHERE c.id=oauth_consents.client_id AND ${clientGuard}) ${check ? "AND EXISTS(" + check.sql + ")" : ""}`,
        bindings: [
          decision,
          hash,
          user,
          sessionHash,
          row.request_json,
          row.client_id,
          this.epoch,
          this.issuer,
          ...clientBindings(row),
          ...(check?.bindings ?? []),
        ],
      },
    ];
    if (selection) {
      statements.push(
        {
          sql: `INSERT INTO oauth_grants(id,client_id,user_id,resource,redirect_uri,scope,access_mode,authorization_model,expires_at) SELECT ?,client_id,user_id,?,?,?,?,'dynamic',unixepoch()+7776000 FROM oauth_consents WHERE hash=? AND decision_id=?`,
          bindings: [
            decision,
            pending.resource,
            pending.redirect,
            selection.scope,
            selection.access.mode,
            hash,
            decision,
          ],
        },
        ...selectionWrites(user, selection, "g.id=? AND g.user_id=?", [
          decision,
          user,
        ]),
        {
          sql: "INSERT INTO oauth_credentials(hash,grant_id,version,kind,challenge,issued_scope,expires_at,purge_at) SELECT ?,id,version,'code',?,?,unixepoch()+300,unixepoch()+300 FROM oauth_grants WHERE id=?",
          bindings: [
            digest(code),
            pending.challenge,
            connectionScope,
            decision,
          ],
        },
      );
    }
    const result = await this.db.batch(statements);
    if (result[0].meta.changes !== 1) return null;
    const target = new URL(pending.redirect);
    target.searchParams.set("iss", this.issuer);
    if (pending.state !== null) target.searchParams.set("state", pending.state);
    target.searchParams.set(
      selection ? "code" : "error",
      selection ? code : "access_denied",
    );
    return { redirect: target.href, grantId: selection ? decision : null };
  }

  async edit(user: string, input: z.infer<typeof grantEdit>) {
    const checked = grantEdit.safeParse(input);
    if (!checked.success) return { status: "invalid" as const };
    const { id, revision, access, scope, confirmExpansion } = checked.data;
    const row = await this.db.first<
      Client & {
        resource: string;
        redirect_uri: string;
        scope: string;
        access_mode: string;
        authorization_model: "legacy" | "dynamic";
        revision: number;
        version: number;
      }
    >({
      sql: `SELECT ${clientFields},g.resource,g.redirect_uri,g.scope,g.access_mode,g.authorization_model,g.revision,g.version FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id WHERE g.id=? AND g.user_id=? AND g.revoked_at IS NULL AND g.expires_at>unixepoch() AND c.disabled=0 AND c.expires_at>unixepoch()`,
      bindings: [id, user],
    });
    if (
      !row ||
      !this.resourceAllowed(row.resource) ||
      !checkedClient(row, row.redirect_uri)
    )
      return { status: "not_found" as const };
    if (row.revision !== revision) return { status: "conflict" as const };
    if (!scopeAllowed(scope, row.scope_ceiling))
      return { status: "invalid" as const };
    const check = validateSelection(user, { access, scope }, false, true),
      expansionCheck = validateSelection(user, { access, scope }, true, true),
      nonce = opaque(),
      json = JSON.stringify(access.ids);
    // Determine expansion against persisted selection in the same atomic mutation.
    // A change from a dynamic team to explicit sites in that team is a reduction.
    const expansion = `(EXISTS(SELECT 1 FROM json_each(?) j WHERE instr(' '||g.scope||' ',' '||j.value||' ')=0)
 OR (g.access_mode<>'all' AND (?='all'
 OR (?='teams' AND (g.access_mode<>'teams' OR EXISTS(SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(SELECT 1 FROM oauth_grant_teams r WHERE r.grant_id=g.id AND r.team_id=j.value))))
 OR (?='sites' AND EXISTS(SELECT 1 FROM json_each(?) j JOIN sites s ON s.id=j.value WHERE NOT (
 (g.access_mode='sites' AND EXISTS(SELECT 1 FROM oauth_grant_sites r WHERE r.grant_id=g.id AND r.site_id=s.id AND r.team_id=s.team_id))
 OR (g.access_mode='teams' AND EXISTS(SELECT 1 FROM oauth_grant_teams r WHERE r.grant_id=g.id AND r.team_id=s.team_id))
 ))))))`;
    const expansionBindings = [
      JSON.stringify(scope.split(" ")),
      access.mode,
      access.mode,
      json,
      access.mode,
      json,
    ];
    const guard = `g.id=? AND g.user_id=? AND g.revision=? AND g.version=? AND g.client_id=? AND g.resource=? AND g.redirect_uri=? AND g.revoked_at IS NULL AND g.expires_at>unixepoch() AND ${epochGuard} AND EXISTS(SELECT 1 FROM oauth_clients c WHERE c.id=g.client_id AND ${clientGuard}) AND EXISTS(${check.sql})`;
    const guardBindings = [
      id,
      user,
      revision,
      row.version,
      row.client_id,
      row.resource,
      row.redirect_uri,
      this.epoch,
      this.issuer,
      ...clientBindings(row),
      ...check.bindings,
    ];
    // Existing scope ceilings can be reduced even after a role downgrade.
    // Any expansion still requires current authority over the selected resources.
    const preview = await this.db.first<{
      expands: number;
      can_expand: number;
    }>({
      sql: `SELECT ${expansion} AS expands, EXISTS(${expansionCheck.sql}) AS can_expand FROM oauth_grants g WHERE ${guard}`,
      bindings: [
        ...expansionBindings,
        ...expansionCheck.bindings,
        ...guardBindings,
      ],
    });
    if (!preview) return { status: "invalid" as const };
    if (preview.expands && !preview.can_expand)
      return { status: "invalid" as const };
    if (
      (preview.expands || row.authorization_model === "legacy") &&
      !confirmExpansion
    )
      return { status: "confirmation_required" as const };
    // The nonce isolates dependent batch statements even if a competing edit wins
    // the same expected revision. The authenticated owner may change the live grant.
    const results = await this.db.batch([
      {
        sql: `UPDATE oauth_grants AS g SET scope=?,access_mode=?,authorization_model='dynamic',revision=revision+1,edit_id=? WHERE ${guard} AND (NOT ${expansion} OR (?=1 AND EXISTS(${expansionCheck.sql}))) AND (g.authorization_model='dynamic' OR ?=1) RETURNING revision,version`,
        bindings: [
          scope,
          access.mode,
          nonce,
          ...guardBindings,
          ...expansionBindings,
          Number(confirmExpansion),
          ...expansionCheck.bindings,
          Number(confirmExpansion),
        ],
      },
      {
        sql: "UPDATE oauth_credentials SET issued_scope=? WHERE grant_id=? AND version=? AND kind='code' AND issued_scope IS NULL AND EXISTS(SELECT 1 FROM oauth_grants g WHERE g.id=? AND g.user_id=? AND g.edit_id=?)",
        bindings: [row.scope, id, row.version, id, user, nonce],
      },
      ...selectionWrites(
        user,
        { access, scope },
        "g.id=? AND g.user_id=? AND g.edit_id=?",
        [id, user, nonce],
      ),
    ]);
    const updated = results[0].results[0] as
      { revision: number; version: number } | undefined;
    if (!updated) return { status: "conflict" as const };
    return {
      status: "ok" as const,
      revision: updated.revision,
      reconnect: false,
    };
  }
}

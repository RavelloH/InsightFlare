import { z } from "zod";

import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";

import { currentBinding } from "./cimd";
import { oauthClientType } from "./client-presentation";
import { challengePattern, digest, opaque } from "./core";
import { registered } from "./http";
import {
  clientScopeCeilingSql,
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
export const grantEdit = grantSelection.extend({
  id: z.string().min(1).max(120),
  revision: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER - 1),
  confirmExpansion: z.boolean().default(false),
});

const sitePair = z.object({ id: z.string(), team: z.string() });
const ceilingSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("all") }),
  z.object({ mode: z.literal("teams"), ids }),
  z.object({ mode: z.literal("sites"), sites: z.array(sitePair).max(100) }),
]);
type Ceiling = z.infer<typeof ceilingSchema>;
type Access = GrantSelection["access"];
const policySchema = z.object({
  ceiling: ceilingSchema,
  desired: grantSelection,
  hint: z
    .object({
      binding: z.string(),
      expires: z.number().int(),
      siteSnapshot: z.string(),
    })
    .optional(),
});
type Policy = z.infer<typeof policySchema>;

// The grant's live rows remain the only resource authority. Save a ceiling
// before the first edit, including the original team of each explicit site.
// Legacy grants never infer wider permissions from a historical credential.
const currentSelection = `CASE g.access_mode
 WHEN 'sites' THEN json_object('mode','sites','sites',(SELECT json_group_array(json_object('id',site_id,'team',team_id)) FROM oauth_grant_sites WHERE grant_id=g.id))
 WHEN 'teams' THEN json_object('mode','teams','ids',(SELECT json_group_array(team_id) FROM oauth_grant_teams WHERE grant_id=g.id))
 WHEN 'all' THEN json_object('mode','all') END`;

// One unconsumed refresh per family. Prefer its (possibly narrowed) scope
// to an older, still-live access token. Each probe is an indexed top-one read.
const issuedScope = `coalesce(${["refresh", "access", "code"]
  .map(
    (kind) =>
      `(SELECT t.issued_scope FROM oauth_credentials t WHERE t.grant_id=g.id AND t.version=g.version
    AND t.kind='${kind}' AND t.consumed_by IS NULL AND t.expires_at>unixepoch() ORDER BY t.expires_at DESC LIMIT 1)`,
  )
  .join(",")},g.scope)`;
const editFields = `g.edit_policy_json,${issuedScope} AS issued,${currentSelection} AS selected`;
type EditFields = {
  edit_policy_json: string | null;
  issued: string;
  selected: string;
  scope: string;
};
function selections(row: EditFields) {
  const current = ceilingSchema.parse(JSON.parse(row.selected));
  const access: Access =
    current.mode === "sites"
      ? { mode: "sites", ids: current.sites.map((s) => s.id) }
      : { mode: current.mode, ids: current.mode === "all" ? [] : current.ids };
  const policy: Policy =
    row.edit_policy_json === null
      ? { ceiling: current, desired: { access, scope: row.scope } }
      : policySchema.parse(JSON.parse(row.edit_policy_json));
  return { access, policy };
}

// Intersect policies rather than enumerating every site in dynamic grants.
// Only explicit, bounded site IDs participate in the ownership snapshot.
const siteSnapshot = `(SELECT json_group_array(json_object('id',s.id,'team',s.team_id))
 FROM sites s WHERE s.id IN (SELECT value FROM json_each(?)))`;
function intersect(
  ceiling: Ceiling,
  desired: Access,
  snapshot: string,
): Access {
  if (ceiling.mode === "all") return desired;
  const sites = z.array(sitePair).max(100).parse(JSON.parse(snapshot));
  if (ceiling.mode === "sites") {
    const allowed = ceiling.sites.filter((s) =>
      sites.some((now) => now.id === s.id && now.team === s.team),
    );
    return {
      mode: "sites",
      ids: allowed
        .filter(
          (s) =>
            desired.mode === "all" ||
            desired.ids.includes(desired.mode === "teams" ? s.team : s.id),
        )
        .map((s) => s.id),
    };
  }
  if (desired.mode === "sites")
    return {
      mode: "sites",
      ids: sites.filter((s) => ceiling.ids.includes(s.team)).map((s) => s.id),
    };
  return {
    mode: "teams",
    ids: ceiling.ids.filter(
      (id) => desired.mode === "all" || desired.ids.includes(id),
    ),
  };
}
function receipt(desired: GrantSelection, access: Access, scope: string) {
  const reauthorization = {
    scope: desired.scope
      .split(" ")
      .filter((s) => !scope.split(" ").includes(s)),
    access:
      desired.access.mode !== access.mode ||
      desired.access.ids.some((id) => !access.ids.includes(id)),
  };
  return { effective: { scope, access }, reauthorization };
}
function within(scope: string, issued: string) {
  return scope
    .split(" ")
    .filter((s) => issued.split(" ").includes(s))
    .join(" ");
}

export const editHintCookie = "__Host-if_oauth_edit";
const hintSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,120}$/),
  proof: z.string().regex(challengePattern),
});
type Hint = z.infer<typeof hintSchema>;
const pendingSchema = z.object({
  hint: hintSchema.optional(),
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
function validateSelection(user: string, s: GrantSelection, checkRoles = true) {
  const elevated = s.scope
    .split(" ")
    .some((k) => !permitted(k, "member", "admin").includes(k));
  return {
    sql: `WITH chosen AS (${selectedSql}) SELECT 1 WHERE EXISTS(SELECT 1 FROM chosen)
AND (?='all' OR (?='sites' AND (SELECT count(*) FROM chosen)=?) OR (?='teams' AND (SELECT count(DISTINCT team_id) FROM chosen)=?))
AND (?=0 OR EXISTS(SELECT 1 FROM chosen WHERE role IN ('owner','admin')))
AND (?=0 OR EXISTS(SELECT 1 FROM users WHERE id=? AND system_role='admin'))`,
    bindings: [
      ...selectionBindings(user, s),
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
function hintBinding(
  row: Client & { resource: string; redirect_uri: string; version: number },
  user: string,
  sessionHash: string,
  revision: number,
  hint: Hint,
  epoch: string,
) {
  return digest(
    JSON.stringify([
      user,
      sessionHash,
      epoch,
      row.client_id,
      ...clientBindings(row),
      row.resource,
      row.redirect_uri,
      row.version,
      revision,
      hint.id,
      hint.proof,
    ]),
  );
}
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

  // A short-lived, same-browser hint can suggest an edited selection. It is
  // not proof that the OAuth client is reconnecting a particular installation.
  // Never merge grants or transfer credentials based on this hint.
  async editHint(
    request: Request,
    user: string,
    sessionHash: string,
    clientId: string,
    pending: Pending,
  ) {
    const cookies = (request.headers.get("cookie") ?? "")
      .split(";")
      .map((c) => c.trim())
      .filter((c) => c.startsWith(editHintCookie + "="));
    if (cookies.length !== 1) return;
    const match = /^([A-Za-z0-9_-]{1,120})\.([A-Za-z0-9_-]{43})$/.exec(
      cookies[0].slice(editHintCookie.length + 1),
    );
    if (!match) return;
    const hint = { id: match[1], proof: digest(match[2]) };
    if (await this.prefill(user, sessionHash, clientId, { ...pending, hint }))
      return hint;
  }

  private async prefill(
    user: string,
    sessionHash: string,
    clientId: string,
    pending: Pending,
  ) {
    const { hint, redirect, resource } = pending;
    if (!hint) return null;
    const row = await this.db.first<
      Client & {
        resource: string;
        redirect_uri: string;
        revision: number;
        version: number;
        edit_policy_json: string;
      }
    >({
      sql: `SELECT ${clientFields},g.resource,g.redirect_uri,g.version,g.revision,g.edit_policy_json FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id
      WHERE g.id=? AND g.user_id=? AND g.client_id=? AND g.resource=? AND g.redirect_uri=?
      AND g.revoked_at IS NULL AND g.expires_at>unixepoch() AND c.disabled=0 AND c.expires_at>unixepoch() AND ${epochGuard}`,
      bindings: [
        hint.id,
        user,
        clientId,
        resource,
        redirect,
        this.epoch,
        this.issuer,
      ],
    });
    if (!row || !row.edit_policy_json || !checkedClient(row, redirect))
      return null;
    let policy: Policy;
    try {
      policy = policySchema.parse(JSON.parse(row.edit_policy_json));
    } catch {
      return null;
    }
    const { desired, hint: receipt } = policy;
    if (
      !receipt ||
      receipt.binding !==
        hintBinding(row, user, sessionHash, row.revision, hint, this.epoch) ||
      !scopeAllowed(desired.scope, row.scope_ceiling)
    )
      return null;
    const check = validateSelection(user, desired);
    const sql = `SELECT 1 FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id
      WHERE g.id=? AND g.user_id=? AND g.version=? AND g.revision=? AND g.resource=? AND g.redirect_uri=? AND g.client_id=?
      AND g.revoked_at IS NULL AND g.expires_at>unixepoch() AND g.edit_policy_json=? AND unixepoch()<?
      AND ${clientGuard} AND ${siteSnapshot}=? AND EXISTS(${check.sql})`;
    const bindings = [
      hint.id,
      user,
      row.version,
      row.revision,
      resource,
      redirect,
      clientId,
      row.edit_policy_json,
      receipt.expires,
      ...clientBindings(row),
      JSON.stringify(desired.access.mode === "sites" ? desired.access.ids : []),
      receipt.siteSnapshot,
      ...check.bindings,
    ];
    if (!(await this.db.first({ sql, bindings }))) return null;
    return { desired, sql, bindings };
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
      const source = await this.prefill(user, sessionHash, row.client_id, p);
      if (p.hint && !source) return null;
      // Do not return state, PKCE challenge, request JSON or full callback URL.
      const allowedScopes = row.scope_ceiling
        .split(" ")
        .filter((s) => supported.includes(s));
      return {
        clientId: row.client_id,
        ...(source ? { prefill: source.desired } : {}),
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
      Client &
        EditFields & {
          id: string;
          name: string;
          resource: string;
          redirect_uri: string;
          scope: string;
          access_mode: "sites" | "teams" | "all";
          revision: number;
          revoked_at: number | null;
          expires_at: number;
          created_at: number;
          last_used_at: number | null;
          client_active: number;
        }
    >({
      sql: `SELECT g.id,c.name,${clientFields},g.resource,g.redirect_uri,g.scope,g.access_mode,g.revision,g.revoked_at,min(g.expires_at,c.expires_at) AS expires_at,g.created_at,g.last_used_at,(c.disabled=0 AND c.expires_at>unixepoch()) AS client_active,
${editFields} FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id WHERE g.id=? AND g.user_id=? AND ${epochGuard}`,
      bindings: [id, user, this.epoch, this.issuer],
    });
    if (!row || !this.resourceAllowed(row.resource)) return null;
    try {
      const { access, policy } = selections(row);
      return {
        id: row.id,
        clientId: row.client_id,
        clientType: oauthClientType(row.client_id, row.redirect_uri, row.name),
        name: row.name,
        host: new URL(row.redirect_uri).host,
        resource: row.resource,
        ...policy.desired,
        ...receipt(
          policy.desired,
          access,
          within(within(row.scope, row.issued), row.scope_ceiling),
        ),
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
    const source = selection
      ? await this.prefill(user, sessionHash, row.client_id, pending)
      : null;
    if (selection && pending.hint && !source) return null;
    const decision = opaque(),
      code = opaque();
    const check = selection ? validateSelection(user, selection) : null;
    const statements: DatabaseStatement[] = [
      {
        sql: `UPDATE oauth_consents SET decision_id=? WHERE hash=? AND user_id=? AND session_hash=? AND request_json=? AND client_id=? AND expires_at>unixepoch() AND decision_id IS NULL AND ${epochGuard} AND EXISTS(SELECT 1 FROM oauth_clients c WHERE c.id=oauth_consents.client_id AND ${clientGuard}) ${check ? "AND EXISTS(" + check.sql + ")" : ""} ${source ? "AND EXISTS(" + source.sql + ")" : ""}`,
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
          ...(source?.bindings ?? []),
        ],
      },
    ];
    if (source && pending.hint)
      statements.push({
        sql: "UPDATE oauth_grants SET edit_policy_json=json_remove(edit_policy_json,'$.hint') WHERE id=? AND EXISTS(SELECT 1 FROM oauth_consents WHERE hash=? AND decision_id=?)",
        bindings: [pending.hint.id, hash, decision],
      });
    if (selection) {
      statements.push(
        {
          sql: `INSERT INTO oauth_grants(id,client_id,user_id,resource,redirect_uri,scope,access_mode,expires_at) SELECT ?,client_id,user_id,?,?,?,?,unixepoch()+7776000 FROM oauth_consents WHERE hash=? AND decision_id=?`,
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
          sql: "INSERT INTO oauth_credentials(hash,grant_id,version,kind,challenge,issued_scope,expires_at,purge_at) SELECT ?,id,version,'code',?,scope,unixepoch()+300,unixepoch()+300 FROM oauth_grants WHERE id=?",
          bindings: [digest(code), pending.challenge, decision],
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

  async edit(
    user: string,
    input: z.infer<typeof grantEdit>,
    browser?: { sessionHash: string; nonce: string },
  ) {
    const checked = grantEdit.safeParse(input);
    if (!checked.success) return { status: "invalid" as const };
    const { id, revision, access, scope, confirmExpansion } = checked.data;
    const row = await this.db.first<
      Client &
        EditFields & {
          resource: string;
          redirect_uri: string;
          scope: string;
          access_mode: string;
          revision: number;
          version: number;
        }
    >({
      sql: `SELECT ${clientFields},g.resource,g.redirect_uri,g.scope,g.access_mode,g.revision,g.version,${editFields} FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id WHERE g.id=? AND g.user_id=? AND g.revoked_at IS NULL AND g.expires_at>unixepoch() AND c.disabled=0 AND c.expires_at>unixepoch()`,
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
    let ceiling: Ceiling;
    try {
      ceiling = selections(row).policy.ceiling;
    } catch {
      return { status: "invalid" as const };
    }
    const desired = { access, scope };
    const boundedScope = within(scope, row.issued);
    if (!validScopes(row.issued) || !validScopes(boundedScope))
      return { status: "invalid" as const };
    const siteIds = JSON.stringify(
      ceiling.mode === "sites"
        ? ceiling.sites.map((s) => s.id)
        : access.mode === "sites"
          ? access.ids
          : [],
    );
    const check = validateSelection(user, { access, scope }, false),
      expansionCheck = validateSelection(user, { access, scope }),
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
    const guard = `g.id=? AND g.user_id=? AND g.revision=? AND g.client_id=? AND g.resource=? AND g.redirect_uri=? AND g.revoked_at IS NULL AND g.expires_at>unixepoch() AND ${epochGuard} AND EXISTS(SELECT 1 FROM oauth_clients c WHERE c.id=g.client_id AND ${clientGuard}) AND EXISTS(${check.sql})`;
    const guardBindings = [
      id,
      user,
      revision,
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
      snapshot: string;
      desired_sites: string;
    }>({
      sql: `SELECT ${expansion} AS expands, EXISTS(${expansionCheck.sql}) AS can_expand,${siteSnapshot} AS snapshot,${siteSnapshot} AS desired_sites FROM oauth_grants g WHERE ${guard}`,
      bindings: [
        ...expansionBindings,
        ...expansionCheck.bindings,
        siteIds,
        access.mode === "sites" ? json : "[]",
        ...guardBindings,
      ],
    });
    if (!preview) return { status: "invalid" as const };
    if (preview.expands && !preview.can_expand)
      return { status: "invalid" as const };
    if (preview.expands && !confirmExpansion)
      return { status: "confirmation_required" as const };
    const effectiveAccess = intersect(ceiling, access, preview.snapshot);
    const details = receipt(desired, effectiveAccess, boundedScope);
    const reconnect =
      details.reauthorization.access ||
      details.reauthorization.scope.length > 0;
    const policy: Policy = { ceiling, desired };
    if (reconnect && browser)
      policy.hint = {
        binding: hintBinding(
          row,
          user,
          browser.sessionHash,
          revision + 1,
          { id, proof: digest(browser.nonce) },
          this.epoch,
        ),
        expires: Math.floor(Date.now() / 1000) + 600,
        siteSnapshot: preview.desired_sites,
      };
    // The nonce isolates dependent batch statements even if a competing edit wins
    // the same expected revision. An old grant cannot receive an expanded token.
    const results = await this.db.batch([
      {
        sql: `UPDATE oauth_grants AS g SET scope=?,access_mode=?,revision=revision+1,edit_policy_json=?,edit_id=? WHERE ${guard} AND g.version=? AND ${issuedScope}=? AND ${siteSnapshot}=? AND ${siteSnapshot}=? AND (NOT ${expansion} OR (?=1 AND EXISTS(${expansionCheck.sql}))) RETURNING revision,version`,
        bindings: [
          boundedScope,
          effectiveAccess.mode,
          JSON.stringify(policy),
          nonce,
          ...guardBindings,
          row.version,
          row.issued,
          siteIds,
          preview.snapshot,
          access.mode === "sites" ? json : "[]",
          preview.desired_sites,
          ...expansionBindings,
          Number(confirmExpansion),
          ...expansionCheck.bindings,
        ],
      },
      ...selectionWrites(
        user,
        { access: effectiveAccess, scope: boundedScope },
        "g.id=? AND g.user_id=? AND g.edit_id=?",
        [id, user, nonce],
      ),
      // Membership changes can further narrow the written rows. Report the
      // actual selection committed by this mutation, never a stale preview.
      {
        sql: `SELECT ${currentSelection} AS selected FROM oauth_grants g WHERE g.id=? AND g.user_id=? AND g.edit_id=?`,
        bindings: [id, user, nonce],
      },
    ]);
    const updated = results[0].results[0] as
      { revision: number; version: number } | undefined;
    if (!updated) return { status: "conflict" as const };
    const written = results[results.length - 1].results[0] as {
      selected: string;
    };
    const { access: actual } = selections({ ...row, ...written });

    return {
      status: "ok" as const,
      revision: updated.revision,
      reconnect,
      ...receipt(desired, actual, boundedScope),
    };
  }
}

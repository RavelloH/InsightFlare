// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createSessionToken } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";
import { withPayload } from "@/lib/mcp/__tests__/tool-payload";
import { mcp } from "@/lib/mcp/server";
import { toolsForUser } from "@/lib/mcp/user-dispatch";

import { loadMigrations } from "../../../scripts/schema/database";
import { digest, exchange, opaque } from "./core";
import { type GrantAccessContext, GrantAccessResolver } from "./grant-access";
import { oauthEndpoint } from "./http";
import { connectionScope, supported } from "./scopes";
import { beginUserConsent } from "./user-consent";
import { userGrantApi } from "./user-grant-api";
import { type GrantSelection, UserGrantService } from "./user-grants";
import { manageUserGrants } from "./user-manage";
import { UserOAuthStore } from "./user-store";

const resource = "https://instance.example.org/mcp";
const allScopes =
  "analytics:read analysis:read analysis:write analytics_detail:read journey:read site:read site:write tracking:read tracking:write system:read";
const migration = readFileSync("migrations/0057_oauth_user_grants.sql", "utf8");
const resourceMigration = readFileSync(
  "migrations/0058_analysis_resource_authorization.sql",
  "utf8",
);
const siteOnboardingMigration = readFileSync(
  "migrations/0060_mcp_site_onboarding.sql",
  "utf8",
);
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function oldDatabase(mode: "install" | "upgrade" = "install") {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  void mode;
  for (const item of loadMigrations())
    if (item.file < "0057_") db.exec(item.sql);
  db.exec(`PRAGMA foreign_keys=ON;
    INSERT INTO users(id,email,system_role) VALUES('u','u@example.org','user'),('other','other@example.org','user');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES('a','A','a','u'),('b','B','b','other'),('c','C','c','other');
    INSERT INTO team_members(team_id,user_id,role) VALUES('a','u','owner'),('b','u','member'),('b','other','owner'),('c','other','owner');
    INSERT INTO sites(id,team_id,name,domain) VALUES('a1','a','A1','a1.example.org'),('a2','a','A2','a2.example.org'),('b1','b','B1','b1.example.org'),('b2','b','B2','b2.example.org'),('c1','c','C1','c1.example.org');
    INSERT INTO configs(config_key,value_json) VALUES('instance','{"publicOrigin":"https://instance.example.org","epoch":"epoch"}');
    INSERT INTO oauth_clients(id,name,redirects,registration,allowed_scope,expires_at) VALUES('client','Client','["https://client.example.org/cb"]','manual','${allScopes}',unixepoch()+3600);
    INSERT INTO api_keys(id,team_id,name,key_prefix,key_hash) VALUES('key','a','Key','prefix','hash');
    INSERT INTO oauth_grants(id,client_id,user_id,team_id,resource,redirect_uri,scope,expires_at) VALUES('old','client','u','a','${resource}','https://client.example.org/cb','analytics:read',unixepoch()+3600);
    INSERT INTO oauth_grant_sites VALUES('old','a1');
    INSERT INTO oauth_credentials(hash,grant_id,version,kind,issued_scope,expires_at,purge_at) VALUES('old-token','old',1,'access','analytics:read',unixepoch()+3600,unixepoch()+3600);
    INSERT INTO oauth_consents(hash,client_id,user_id,session_hash,request_json,expires_at) VALUES('old-consent','client','u','session','{}',unixepoch()+300);
    INSERT INTO oauth_login_requests(hash,client_id,request_params,expires_at) VALUES('old-login','client','a=b',unixepoch()+300);
  `);
  return db;
}
function migrate(db: DatabaseSync) {
  db.exec("BEGIN");
  try {
    db.exec(migration);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
function seed(db: DatabaseSync) {
  const insert = db.prepare(
    "INSERT INTO oauth_grants(id,client_id,user_id,resource,redirect_uri,scope,access_mode,expires_at) VALUES(?,'client','u',?,'https://client.example.org/cb',?,?,unixepoch()+3600)",
  );
  for (const [id, mode] of [
    ["explicit", "sites"],
    ["selected", "teams"],
    ["everything", "all"],
    ["empty-sites", "sites"],
    ["empty-teams", "teams"],
  ])
    insert.run(id, resource, allScopes, mode);
  db.exec(`INSERT INTO oauth_grant_sites VALUES('explicit','a1','a'),('explicit','b1','b');
    INSERT INTO oauth_grant_teams VALUES('selected','a'),('selected','b');`);
}
function fixture() {
  const db = oldDatabase();
  migrate(db);
  db.exec(resourceMigration);
  seed(db);
  db.exec(siteOnboardingMigration);
  db.exec(
    readFileSync("migrations/0061_oauth_dynamic_authorization.sql", "utf8"),
  );
  db.exec(readFileSync("migrations/0062_project_model.sql", "utf8"));
  const runtime = createDatabaseRuntime(createSqliteD1Database(db));
  const resolver = (
    grantId: string,
    overrides: Partial<GrantAccessContext> = {},
  ) =>
    new GrantAccessResolver(runtime, {
      grantId,
      userId: "u",
      resource,
      version: 1,
      permissionCeiling: allScopes.split(" "),
      ...overrides,
    });
  return { db, resolver };
}

describe("Analysis resource authorization migration", () => {
  it("revokes expanded old grants without touching basic tokens or team API keys", () => {
    const db = oldDatabase();
    migrate(db);
    const insert = db.prepare(
      "INSERT INTO oauth_grants(id,client_id,user_id,resource,redirect_uri,scope,access_mode,expires_at) VALUES(?,'client','u',?,'https://client.example.org/cb',?,'all',unixepoch()+3600)",
    );
    insert.run("basic", resource, "analytics:read");
    insert.run("read", resource, "analytics:read analysis:read");
    insert.run(
      "delete",
      resource,
      "analytics:read analysis:read analysis:delete",
    );
    insert.run("schema", resource, "analytics:read event_schema:read");
    insert.run(
      "values",
      resource,
      "analytics:read event_schema:read analytics_detail:read",
    );
    insert.run("api", resource.replace("/mcp", "/api/v1"), "analytics:read");
    db.exec(
      "UPDATE oauth_clients SET allowed_scope='analytics:read analysis:read analysis:delete' WHERE id='client'",
    );
    db.exec(resourceMigration);
    expect(
      db
        .prepare(
          "SELECT id FROM oauth_grants WHERE revoked_at IS NULL ORDER BY id",
        )
        .all(),
    ).toEqual([{ id: "basic" }, { id: "schema" }]);
    expect(
      db
        .prepare("SELECT allowed_scope FROM oauth_clients WHERE id='client'")
        .get(),
    ).toEqual({ allowed_scope: "analytics:read analysis:read" });
    expect(db.prepare("SELECT id FROM api_keys WHERE id='key'").get()).toEqual({
      id: "key",
    });
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name='mcp_resource_create_receipts'",
        )
        .get(),
    ).toBeTruthy();
  });
});

describe("unified creation receipt migration", () => {
  it("retries incomplete initialization without creating another resource", async () => {
    const { db } = fixture();
    const runtime = createDatabaseRuntime(createSqliteD1Database(db));
    const { createWithReceipt } =
      await import("@/lib/resources/mutation/receipts");
    const context = {
      grantId: "selected",
      siteId: null,
      scopeKey: "team:a",
      kind: "site" as const,
      key: "retry-site",
    };
    let fail = true;
    const initialize = async () => {
      if (fail) throw Error("temporary KV failure");
    };
    const create = () =>
      createWithReceipt(
        runtime,
        context,
        { name: "Pending" },
        (id) => ({
          sql: "INSERT INTO sites(id,team_id,name,domain) VALUES(?,?,?,?)",
          bindings: [id, "a", "Pending", "pending.example.org"],
        }),
        { initialize },
      );
    await expect(create()).rejects.toThrow("temporary KV failure");
    expect(
      db
        .prepare(
          "SELECT status FROM mcp_resource_create_receipts WHERE kind='site'",
        )
        .get(),
    ).toEqual({ status: "pending" });
    fail = false;
    const id = await create();
    expect(await create()).toBe(id);
    expect(
      db.prepare("SELECT count(*) AS n FROM sites WHERE name='Pending'").get(),
    ).toEqual({ n: 1 });
    expect(
      db
        .prepare(
          "SELECT status FROM mcp_resource_create_receipts WHERE kind='site'",
        )
        .get(),
    ).toEqual({ status: "ready" });
  });

  it("preserves existing receipt identity, payload, lifecycle and foreign keys", () => {
    const db = oldDatabase();
    migrate(db);
    db.exec(resourceMigration);
    seed(db);
    db.prepare(
      "INSERT INTO mcp_resource_create_receipts(id,grant_id,site_id,kind,payload_hash,resource_id,created_at) VALUES(?,?,?,?,?,?,?)",
    ).run(
      "historical",
      "explicit",
      "a1",
      "annotation",
      "payload",
      "resource",
      123,
    );
    db.exec(siteOnboardingMigration);
    expect(
      db
        .prepare(
          "SELECT * FROM mcp_resource_create_receipts WHERE id='historical'",
        )
        .get(),
    ).toMatchObject({
      grant_id: "explicit",
      site_id: "a1",
      kind: "annotation",
      payload_hash: "payload",
      resource_id: "resource",
      created_at: 123,
      status: "ready",
      api_key_id: null,
    });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    db.exec("DELETE FROM oauth_grants WHERE id='explicit'");
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM mcp_resource_create_receipts WHERE id='historical'",
        )
        .get(),
    ).toEqual({ n: 0 });
  });
});

describe("OAuth user grant V2 migration", () => {
  it("preserves legacy confidential registrations but disables their obsolete secrets", () => {
    const db = oldDatabase();
    db.exec(
      "INSERT INTO oauth_clients(id,name,redirects,registration,secret_hash,expires_at) VALUES('legacy-secret','Legacy','[]','dynamic','old-digest',unixepoch()+3600)",
    );
    migrate(db);
    expect(
      db
        .prepare(
          "SELECT disabled,secret_hash FROM oauth_clients WHERE id='legacy-secret'",
        )
        .get(),
    ).toEqual({ disabled: 1, secret_hash: "old-digest" });
    expect(
      db.prepare("SELECT disabled FROM oauth_clients WHERE id='client'").get(),
    ).toEqual({ disabled: 0 });
  });
  for (const mode of ["install", "upgrade"] as const)
    it("rebuilds only OAuth authorization tables on " + mode, () => {
      const db = oldDatabase(mode);
      const preserved = [
        "users",
        "teams",
        "team_members",
        "sites",
        "api_keys",
        "oauth_clients",
        "configs",
      ];
      const snapshots = preserved.map((table) =>
        db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all(),
      );
      migrate(db);
      preserved.forEach((table, i) =>
        expect(
          db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all(),
        ).toEqual(snapshots[i]),
      );
      for (const table of [
        "oauth_grants",
        "oauth_grant_sites",
        "oauth_grant_teams",
        "oauth_credentials",
        "oauth_consents",
      ])
        expect(db.prepare("SELECT * FROM " + table).all()).toEqual([]);
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name='oauth_login_requests'",
          )
          .get(),
      ).toBeUndefined();
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      seed(db);
      expect(() =>
        db
          .prepare(
            "UPDATE oauth_grants SET access_mode='invalid' WHERE id='explicit'",
          )
          .run(),
      ).toThrow();
      db.exec("DELETE FROM team_members WHERE user_id='u' AND team_id='a'");
      expect(
        db.prepare("SELECT id FROM oauth_grants WHERE id='explicit'").get(),
      ).toEqual({ id: "explicit" });
      db.exec("DELETE FROM oauth_grants WHERE id='explicit'");
      expect(
        db
          .prepare("SELECT * FROM oauth_grant_sites WHERE grant_id='explicit'")
          .all(),
      ).toEqual([]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    });
});

describe("resource resolution", () => {
  it("supports cross-team explicit selections without spreading owner privileges", async () => {
    const { resolver } = fixture();
    const r = resolver("explicit");
    expect(await r.resolveSite("a1", ["analysis:write"])).toMatchObject({
      teamId: "a",
      siteIds: ["a1"],
      scopes: expect.arrayContaining(["analysis:write"]),
    });
    expect(await r.resolveSite("b1")).toMatchObject({
      teamId: "b",
      siteIds: ["b1"],
      scopes: ["analytics:read", "analysis:read", "site:read", "tracking:read"],
    });
    expect(await r.resolveSite("b1", ["analysis:write"])).toBeNull();
    expect(await r.resolveSite("a2")).toBeNull();
    expect(await r.resolveSite("c1")).toBeNull();
    expect((await r.listTeams()).items.map((t) => t.id)).toEqual(["a", "b"]);
    expect((await r.listSites({ teamId: "a" })).items.map((s) => s.id)).toEqual(
      ["a1"],
    );
  });
  it("distinguishes explicit selections, dynamic teams and all resources", async () => {
    const { db, resolver } = fixture();
    db.exec(
      "INSERT INTO sites(id,team_id,name,domain) VALUES('a3','a','A3','a3.example.org'); INSERT INTO team_members(team_id,user_id,role) VALUES('c','u','member')",
    );
    expect(await resolver("explicit").resolveSite("a3")).toBeNull();
    expect(await resolver("selected").resolveSite("a3")).not.toBeNull();
    expect(await resolver("selected").resolveSite("c1")).toBeNull();
    expect(await resolver("everything").resolveSite("c1")).not.toBeNull();
    expect(await resolver("empty-sites").resolveTeam("a")).toBeNull();
    expect(await resolver("empty-teams").resolveTeam("a")).toBeNull();
    expect((await resolver("empty-sites").listSites()).items).toEqual([]);
  });
  it("requires dynamic whole-team authorization and a live management role for team-wide writes", async () => {
    const { db, resolver } = fixture();
    for (const grant of ["selected", "everything"]) {
      expect(
        await resolver(grant).resolveWholeTeam("a", ["analysis:write"]),
      ).toMatchObject({
        teamId: "a",
        siteIds: [],
      });
    }
    for (const grant of ["explicit", "empty-sites", "empty-teams"]) {
      expect(await resolver(grant).resolveWholeTeam("a")).toBeNull();
    }
    expect(await resolver("everything").resolveWholeTeam("b")).toBeNull();
    expect(await resolver("everything").resolveWholeTeam("c")).toBeNull();
    db.exec("UPDATE users SET system_role='admin' WHERE id='u'");
    expect(await resolver("everything").resolveWholeTeam("b")).toBeNull();
    expect(await resolver("everything").resolveWholeTeam("c")).toBeNull();
    db.exec(
      "UPDATE team_members SET site_ids_json='[\"a1\"]' WHERE user_id='u' AND team_id='a'",
    );
    expect(await resolver("everything").resolveWholeTeam("a")).toBeNull();
    db.exec(
      "UPDATE team_members SET site_ids_json='[]', role='member' WHERE user_id='u' AND team_id='a'",
    );
    expect(await resolver("everything").resolveWholeTeam("a")).toBeNull();
  });

  it("dispatches management reads using live grants without analysis permissions", async () => {
    const { db, resolver } = fixture();
    const scopes = [
      "analytics:read",
      "site:read",
      "site:write",
      "tracking:read",
      "tracking:write",
    ];
    db.prepare(
      "UPDATE oauth_clients SET allowed_scope=? WHERE id='client'",
    ).run(scopes.join(" "));
    db.prepare("UPDATE oauth_grants SET scope=? WHERE id='explicit'").run(
      scopes.join(" "),
    );
    const kv = new Map<string, string>([
      [
        "a1",
        JSON.stringify({ siteDomain: "a1.example.org", trackHash: false }),
      ],
    ]);
    const env = {
      DB: createSqliteD1Database(db),
      SITE_SETTINGS_KV: {
        get: async (id: string) => kv.get(id) ?? null,
        put: async (id: string, value: string) => {
          kv.set(id, value);
        },
      },
    } as unknown as Env;
    const run = toolsForUser(
      env,
      {
        kind: "oauth-user",
        accessMode: "sites",
        grantId: "explicit",
        userId: "u",
        version: 1,
        resource,
        permissionCeiling: scopes,
        protocolScopes: scopes,
        authorizationModel: "legacy",
        scopes,
      },
      resolver("explicit", { permissionCeiling: scopes }),
      new AbortController().signal,
      "https://instance.example.org",
    );
    const subject = { type: "site", id: "a1" };
    const siteState = (await run("get_resource", {
      subject,
      type: "site",
      id: "a1",
      includeConfig: true,
    })) as { version: string };
    expect(siteState).toMatchObject({
      data: { id: "a1", name: "A1", domain: "a1.example.org" },
      version: expect.any(String),
    });
    await expect(
      run("update_site", {
        subject,
        id: "a1",
        expectedVersion: siteState.version,
        dryRun: false,
        data: { name: "A1 Updated" },
      }),
    ).resolves.toMatchObject({ data: { id: "a1", name: "A1 Updated" } });
    await expect(
      run("update_site", {
        subject,
        id: "a1",
        expectedVersion: siteState.version,
        dryRun: false,
        data: { name: "Stale" },
      }),
    ).rejects.toThrow("conflict");
    const settingsState = (await run("get_resource", {
      subject,
      type: "tracking_settings",
      id: "a1",
    })) as { version: string };
    expect(settingsState).toMatchObject({
      data: {
        tracking: { trackHash: false, allowedDomains: ["a1.example.org"] },
        privacy: { respectDoNotTrack: false, anonymizeIp: true },
      },
      version: expect.any(String),
    });
    await expect(
      run("update_site_settings", {
        subject,
        id: "a1",
        type: "tracking",
        expectedVersion: settingsState.version,
        dryRun: false,
        data: { trackHash: true },
      }),
    ).resolves.toMatchObject({ data: { trackHash: true } });
    await expect(
      run("create_site", {
        teamId: "a",
        idempotencyKey: "explicit-grant-create-001",
        dryRun: false,
        data: { name: "Blocked", domain: "blocked.example.org" },
      }),
    ).rejects.toThrow("denied");
    await expect(
      run("update_site", {
        subject: { type: "site", id: "b1" },
        id: "b1",
        expectedVersion: "not-used",
        dryRun: false,
        data: { name: "Forbidden" },
      }),
    ).rejects.toThrow("denied");
    // Reading a site's definition takes site:read, not analysis:read.
    await expect(
      run("get_resource", { subject, type: "site", id: "a1" }),
    ).resolves.toMatchObject({ data: { id: "a1" } });
    await expect(
      run("get_resource", { subject, type: "tracking_settings", id: "a2" }),
    ).rejects.toThrow("invalid_input");
    for (const name of ["get_tracking_setup", "verify_tracking"] as const) {
      await expect(
        run(name, { subject: { type: "site", id: "a2" } }),
      ).rejects.toThrow("denied");
    }
    db.exec("DELETE FROM team_members WHERE user_id='u' AND team_id='a'");
    await expect(run("get_tracking_setup", { subject })).rejects.toThrow(
      "denied",
    );
  });

  it("creates sites idempotently and applies versioned site and settings updates", async () => {
    const { db, resolver } = fixture();
    const scopes = [
      "analytics:read",
      "site:read",
      "site:write",
      "tracking:read",
      "tracking:write",
    ];
    const team = await resolver("selected").resolveWholeTeam("a", [
      "site:write",
    ]);
    expect(team).toMatchObject({ teamId: "a", siteIds: [] });
    const kv = new Map<string, string>();
    const env = {
      DB: createSqliteD1Database(db),
      SITE_SETTINGS_KV: {
        get: async (id: string) => kv.get(id) ?? null,
        put: async (id: string, value: string) => {
          kv.set(id, value);
        },
      },
    } as unknown as Env;
    const signal = new AbortController().signal;
    const run = toolsForUser(
      env,
      {
        kind: "oauth-user",
        accessMode: "teams",
        grantId: "selected",
        userId: "u",
        version: 1,
        resource,
        permissionCeiling: scopes,
        protocolScopes: scopes,
        authorizationModel: "legacy",
        scopes,
      },
      resolver("selected", { permissionCeiling: scopes }),
      signal,
      "https://instance.example.org",
    );
    const createInput = {
      teamId: "a",
      idempotencyKey: "docs-site-create-001",
      dryRun: false,
      data: {
        name: "Docs",
        domain: "docs.example.org",
        publicEnabled: true,
        publicSlug: "docs",
      },
    };
    const storedSites = () =>
      db.prepare("SELECT * FROM sites ORDER BY id").all();
    const beforeSites = storedSites();
    for (const dryRun of [true, false]) {
      for (const patch of [
        { type: "server" },
        { type: "app" },
        { type: "other" },
        { projectType: "server" },
        { domain: undefined },
        { domain: null },
        { domain: "   " },
        { domain: "bad_host" },
      ]) {
        await expect(
          run("create_site", {
            ...createInput,
            dryRun,
            data: { ...createInput.data, ...patch },
          }),
        ).rejects.toThrow();
      }
    }
    expect(storedSites()).toEqual(beforeSites);
    expect(
      db
        .prepare("SELECT * FROM mcp_resource_create_receipts WHERE kind='site'")
        .all(),
    ).toEqual([]);
    expect(kv.size).toBe(0);
    // No candidate available: a zero-row INSERT must not leave a receipt or initialize KV.
    db.exec(
      "CREATE TRIGGER simulate_no_project_slug BEFORE INSERT ON sites BEGIN SELECT RAISE(IGNORE); END",
    );
    await expect(run("create_site", createInput)).rejects.toThrow("conflict");
    db.exec("DROP TRIGGER simulate_no_project_slug");
    expect(storedSites()).toEqual(beforeSites);
    expect(
      db
        .prepare("SELECT * FROM mcp_resource_create_receipts WHERE kind='site'")
        .all(),
    ).toEqual([]);
    expect(kv.size).toBe(0);
    await expect(
      run("create_site", { ...createInput, dryRun: true }),
    ).resolves.toMatchObject({ valid: true, executed: false });
    const [created, concurrentReplay] = await Promise.all([
      run("create_site", createInput),
      run("create_site", createInput),
    ]);
    expect(concurrentReplay).toEqual(created);
    expect(created).toMatchObject({
      data: {
        name: "Docs",
        domain: "docs.example.org",
        sharing: { publicEnabled: true, publicSlug: "docs" },
      },
      version: expect.any(String),
    });
    const replay = await run("create_site", createInput);
    expect(replay).toEqual(created);
    expect(
      db
        .prepare(
          "SELECT count(*) AS count FROM sites WHERE team_id='a' AND name='Docs'",
        )
        .get(),
    ).toEqual({ count: 1 });
    await expect(
      run("create_site", {
        ...createInput,
        data: { name: "Different", domain: "docs.example.org" },
      }),
    ).rejects.toThrow("conflict");
    expect(
      db
        .prepare(
          "SELECT status FROM mcp_resource_create_receipts WHERE kind='site'",
        )
        .get(),
    ).toEqual({ status: "ready" });

    const siteId = (created as { data: { id: string } }).data.id;
    expect(
      db
        .prepare("SELECT project_type,project_slug FROM sites WHERE id=?")
        .get(siteId),
    ).toEqual({ project_type: "web", project_slug: "docs" });
    const subject = { type: "site" as const, id: siteId };
    const before = (await run("get_resource", {
      subject,
      type: "site",
      id: siteId,
      includeConfig: true,
    })) as { version: string };
    const beforeEdit = storedSites();
    const beforeKv = [...kv];
    for (const dryRun of [true, false]) {
      for (const data of [
        { type: "web" },
        { type: "app" },
        { type: "server" },
        { domain: "" },
        { domain: null },
        { domain: "bad_host" },
      ]) {
        await expect(
          run("update_site", {
            subject,
            id: siteId,
            expectedVersion: before.version,
            dryRun,
            data,
          }),
        ).rejects.toThrow();
      }
    }
    expect(storedSites()).toEqual(beforeEdit);
    expect([...kv]).toEqual(beforeKv);
    db.prepare(
      "UPDATE sites SET public_enabled=1,public_slug='taken' WHERE id='a1'",
    ).run();
    await expect(
      run("update_site", {
        subject,
        id: siteId,
        expectedVersion: before.version,
        dryRun: true,
        data: { publicEnabled: true, publicSlug: "taken" },
      }),
    ).rejects.toThrow("conflict");
    await expect(
      run("update_site", {
        subject,
        id: siteId,
        expectedVersion: before.version,
        dryRun: true,
        data: { name: "Preview only", publicEnabled: false },
      }),
    ).resolves.toMatchObject({
      valid: true,
      executed: false,
      version: before.version,
    });
    expect(
      db
        .prepare("SELECT name,public_enabled FROM sites WHERE id=?")
        .get(siteId),
    ).toEqual({ name: "Docs", public_enabled: 1 });
    const updated = (await run("update_site", {
      subject,
      id: siteId,
      expectedVersion: before.version,
      dryRun: false,
      data: { name: "Docs v2" },
    })) as { version: string };
    expect(updated).toMatchObject({
      data: { id: siteId, name: "Docs v2" },
      version: expect.any(String),
    });
    const editedReplay = await run("create_site", createInput);
    expect(editedReplay).toEqual(updated);
    const restored = (await run("update_site", {
      subject,
      id: siteId,
      expectedVersion: updated.version,
      dryRun: false,
      data: { name: "Docs" },
    })) as { version: string };
    expect(restored).toMatchObject({
      data: { id: siteId, name: "Docs" },
      version: expect.any(String),
    });
    expect(restored.version).not.toBe(before.version);
    await expect(
      run("update_site", {
        subject,
        id: siteId,
        expectedVersion: before.version,
        dryRun: false,
        data: { name: "Stale" },
      }),
    ).rejects.toThrow("conflict");

    const settingsBefore = (await run("get_resource", {
      subject,
      type: "tracking_settings",
      id: siteId,
    })) as { version: string };
    expect(settingsBefore.version).toBeTruthy();
    for (const dryRun of [true, false]) {
      await expect(
        run("update_site_settings", {
          subject,
          id: siteId,
          type: "tracking",
          expectedVersion: settingsBefore.version,
          dryRun,
          data: { allowedDomains: ["cdn.example.org"] },
        }),
      ).rejects.toThrow("invalid_input");
    }
    const settingsAfter = await run("update_site_settings", {
      subject,
      id: siteId,
      type: "tracking",
      data: { trackHash: false },
      expectedVersion: settingsBefore.version,
      dryRun: false,
    });
    expect(settingsAfter).toMatchObject({
      data: { trackHash: false },
      version: expect.any(String),
    });
    await expect(
      run("update_site_settings", {
        subject,
        id: siteId,
        type: "tracking",
        data: { trackQuery: true },
        expectedVersion: settingsBefore.version,
        dryRun: false,
      }),
    ).rejects.toThrow("conflict");

    const trackingInput = {
      subject,
      id: siteId,
      type: "tracking",
      expectedVersion: (settingsAfter as { version: string }).version,
      data: {
        trackQuery: true,
        autoTrackOutboundLinks: true,
        trackingStrength: "smart",
        allowedDomains: ["docs.example.org", "cdn.example.org"],
        excludedPaths: ["/internal"],
        trackWebVitals: false,
      },
    };
    await expect(
      run("update_site_settings", { ...trackingInput, dryRun: true }),
    ).resolves.toMatchObject({
      valid: true,
      executed: false,
      version: trackingInput.expectedVersion,
    });
    const trackingUpdated = (await run("update_site_settings", {
      ...trackingInput,
      dryRun: false,
    })) as { version: string };
    expect(trackingUpdated).toMatchObject({ data: trackingInput.data });
    const privacyInput = {
      subject,
      id: siteId,
      type: "privacy",
      expectedVersion: trackingUpdated.version,
      data: { respectDoNotTrack: true, euMode: true },
    };
    await expect(
      run("update_site_settings", { ...privacyInput, dryRun: true }),
    ).resolves.toMatchObject({
      valid: true,
      executed: false,
      version: trackingUpdated.version,
    });
    await expect(
      run("get_resource", { subject, type: "tracking_settings", id: siteId }),
    ).resolves.toMatchObject({
      version: trackingUpdated.version,
      data: { tracking: { trackingStrength: "smart" } },
    });
    const privacyUpdated = (await run("update_site_settings", {
      ...privacyInput,
      dryRun: false,
    })) as { version: string };
    expect(privacyUpdated).toMatchObject({ data: privacyInput.data });
    expect(privacyUpdated.version).not.toBe(trackingUpdated.version);
    await expect(
      run("get_resource", { subject, type: "tracking_settings", id: siteId }),
    ).resolves.toMatchObject({
      version: privacyUpdated.version,
      data: {
        privacy: privacyInput.data,
        tracking: {
          trackingStrength: "weak",
          trackQuery: true,
          autoTrackOutboundLinks: true,
          allowedDomains: trackingInput.data.allowedDomains,
        },
      },
    });
    await expect(
      run("update_site_settings", {
        ...privacyInput,
        expectedVersion: privacyUpdated.version,
        data: { respectDoNotTrack: false, euMode: false },
        dryRun: false,
      }),
    ).resolves.toMatchObject({
      data: { respectDoNotTrack: false, euMode: false },
    });

    const ruleVersion = (await run("get_resource", {
      subject,
      type: "tracking_settings",
      id: siteId,
    })) as { version: string };
    const ruleInput = {
      subject,
      id: siteId,
      type: "blocking",
      expectedVersion: ruleVersion.version,
      data: { paths: ["/private/*"], countries: ["DE"] },
    };
    await expect(
      run("update_site_settings", { ...ruleInput, dryRun: true }),
    ).resolves.toMatchObject({
      valid: true,
      executed: false,
      preview: {
        versionReserved: false,
        consistency: "best_effort",
        changes: expect.arrayContaining([
          expect.objectContaining({ field: "blocking" }),
        ]),
      },
    });
    const rules = (await run("update_site_settings", {
      ...ruleInput,
      dryRun: false,
    })) as { version: string };
    expect(rules).toMatchObject({
      data: {
        valid: true,
        fields: {
          paths: { source: "versioned", lines: ["/private/*"] },
          countries: { source: "versioned", lines: ["DE"] },
        },
      },
    });
    await expect(
      run("update_site_settings", {
        subject,
        id: siteId,
        type: "tracking",
        expectedVersion: rules.version,
        dryRun: false,
        data: { excludedPaths: ["/other"] },
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      run("get_resource", { subject, id: siteId, type: "tracking_settings" }),
    ).resolves.toMatchObject({
      version: rules.version,
      data: {
        blocking: {
          fields: {
            paths: { lines: ["/private/*"] },
            countries: { lines: ["DE"] },
          },
        },
      },
    });

    // Query rules cannot match parameters the site no longer records.
    const queryRules = (await run("update_site_settings", {
      ...ruleInput,
      expectedVersion: rules.version,
      data: { queryParameters: ["token"] },
      dryRun: false,
    })) as { version: string };
    for (const dryRun of [true, false])
      await expect(
        run("update_site_settings", {
          subject,
          id: siteId,
          type: "tracking",
          expectedVersion: queryRules.version,
          dryRun,
          data: { trackQuery: false },
        }),
      ).rejects.toThrow("validation_failed");

    db.prepare("DELETE FROM sites WHERE id=?").run(siteId);
    await expect(run("create_site", createInput)).rejects.toThrow("conflict");
    expect(
      db.prepare("SELECT count(*) AS count FROM sites WHERE id=?").get(siteId),
    ).toEqual({ count: 0 });
  });

  it("applies membership removal, restrictions, invalid membership JSON and role changes immediately", async () => {
    const { db, resolver } = fixture();
    const r = resolver("everything");
    db.exec(
      "UPDATE team_members SET site_ids_json='[\"a1\"]' WHERE team_id='a' AND user_id='u'",
    );
    expect(await r.resolveSite("a2")).toBeNull();
    expect(await r.resolveTeam("a")).toMatchObject({ siteIds: ["a1"] });
    db.exec(
      "UPDATE team_members SET role='member' WHERE team_id='a' AND user_id='u'",
    );
    expect(await r.resolveSite("a1", ["analysis:write"])).toBeNull();
    db.exec(
      "UPDATE team_members SET site_ids_json='broken' WHERE team_id='a' AND user_id='u'",
    );
    expect(await r.resolveTeam("a")).toBeNull();
    db.exec(
      "UPDATE team_members SET site_ids_json='{}' WHERE team_id='a' AND user_id='u'",
    );
    expect(await r.resolveTeam("a")).toBeNull();
    db.exec("DELETE FROM team_members WHERE team_id='b' AND user_id='u'");
    expect(await r.resolveTeam("b")).toBeNull();
    expect((await r.listSites()).items).toEqual([]);
  });
  it("does not carry an explicit grant to another team when a site moves", async () => {
    const { db, resolver } = fixture();
    db.exec("UPDATE sites SET team_id='b' WHERE id='a1'");
    expect(await resolver("explicit").resolveSite("a1")).toBeNull();
    expect(await resolver("selected").resolveSite("a1")).toMatchObject({
      teamId: "b",
    });
  });
  it("checks token ceiling, current client/grant scopes, system role, version, user and resource", async () => {
    const { db, resolver } = fixture();
    expect(
      await resolver("everything", {
        permissionCeiling: ["analytics:read"],
      }).resolveSite("a1", ["analysis:write"]),
    ).toBeNull();
    expect(
      await resolver("everything", {
        permissionCeiling: ["analysis:write"],
      }).resolveSite("a1"),
    ).toBeNull();
    expect(
      await resolver("everything", { version: 2 }).resolveSite("a1"),
    ).toBeNull();
    expect(
      await resolver("everything", { userId: "other" }).resolveSite("a1"),
    ).toBeNull();
    expect(
      await resolver("everything", {
        resource: "https://instance.example.org/api/v1",
      }).resolveSite("a1"),
    ).toBeNull();
    expect(
      await resolver("everything").resolveSite("a1", ["system:read"]),
    ).toBeNull();
    db.exec("UPDATE users SET system_role='admin' WHERE id='u'");
    expect(
      await resolver("everything").resolveSite("b1", ["system:read"]),
    ).not.toBeNull();
    db.exec(
      "UPDATE oauth_clients SET allowed_scope='analytics:read' WHERE id='client'",
    );
    expect(await resolver("everything").resolveSite("a1")).toMatchObject({
      scopes: ["analytics:read"],
    });
    db.exec("UPDATE oauth_clients SET disabled=1 WHERE id='client'");
    expect(await resolver("everything").resolveSite("a1")).toBeNull();
    db.exec(
      "UPDATE oauth_clients SET disabled=0 WHERE id='client'; UPDATE oauth_grants SET revoked_at=unixepoch() WHERE id='everything'",
    );
    expect(await resolver("everything").resolveSite("a1")).toBeNull();
  });
  it("paginates discovery with bounded results and no inaccessible site", async () => {
    const { db, resolver } = fixture();
    db.exec(
      `WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1000) INSERT INTO sites(id,team_id,name,domain) SELECT printf('x%04d',n),'a','Site','example.org' FROM seq`,
    );
    const r = resolver("everything");
    const first = await r.listSites({ limit: 100 });
    expect(first.items).toHaveLength(100);
    expect(first.next).not.toBeNull();
    const second = await r.listSites({ limit: 100, after: first.next! });
    expect(second.items).toHaveLength(100);
    expect(
      first.items.some((a) => second.items.some((b) => a.id === b.id)),
    ).toBe(false);
    expect(first.items.some((s) => s.teamId === "c")).toBe(false);
    expect(await r.listTeams({ limit: 1 })).toMatchObject({
      items: [{ id: "a" }],
      next: "a",
    });
    expect(await r.listTeams({ limit: 1, after: "a" })).toMatchObject({
      items: [{ id: "b" }],
      next: null,
    });
    await expect(r.listSites({ limit: 101 })).rejects.toThrow(
      "invalid_page_limit",
    );
  });
});

describe("V2 user-owned token exchange", () => {
  function issueCode(
    db: DatabaseSync,
    grantId = "everything",
    targetResource = resource,
  ) {
    const code = opaque(),
      verifier = opaque();
    db.prepare(
      "INSERT INTO oauth_credentials(hash,grant_id,version,kind,challenge,expires_at,purge_at) SELECT ?,id,version,'code',?,unixepoch()+300,unixepoch()+300 FROM oauth_grants WHERE id=?",
    ).run(digest(code), digest(verifier), grantId);
    return {
      kind: "code" as const,
      clientId: "client",
      resource: targetResource,
      token: code,
      verifier,
      redirect: "https://client.example.org/cb",
    };
  }
  function tokenFixture() {
    const { db } = fixture();
    const store = new UserOAuthStore(
      createDatabaseRuntime(createSqliteD1Database(db)),
      "epoch",
    );
    return { db, store };
  }
  it("issues a user ceiling and resolves different roles at each target", async () => {
    const { db, store } = tokenFixture();
    const input = issueCode(db);
    const token = await exchange(store, input);
    expect(token).not.toBeNull();
    expect(token!.scope.split(" ")).toContain("analysis:write");
    expect(token!.scope.split(" ")).not.toContain("system:read");
    const identity = await store.authenticate(token!.access_token, resource);
    expect(identity).toMatchObject({
      kind: "oauth-user",
      grantId: "everything",
      userId: "u",
      accessMode: "all",
      version: 1,
    });
    expect(identity).not.toHaveProperty("teamId");
    expect(identity).not.toHaveProperty("siteIds");
    const resolver = store.resolver(identity!);
    expect(await resolver.resolveSite("a1", ["analysis:write"])).toMatchObject({
      teamId: "a",
    });
    expect(await resolver.resolveSite("b1", ["analysis:write"])).toBeNull();
    expect(await resolver.resolveSite("c1")).toBeNull();
    expect(
      await store.authenticate(
        token!.access_token,
        resource.replace("/mcp", "/api/v1"),
      ),
    ).toBeNull();
    expect(
      db
        .prepare("SELECT last_used_at FROM oauth_grants WHERE id='everything'")
        .get()?.last_used_at,
    ).not.toBeNull();
    expect(
      db
        .prepare("SELECT hash FROM oauth_credentials WHERE hash=?")
        .get(token!.access_token),
    ).toBeUndefined();
  });
  it("enforces PKCE, redirect, client, and resource binding before consuming", async () => {
    const { db, store } = tokenFixture();
    const input = issueCode(db);
    for (const invalid of [
      { clientId: "unknown" },
      { resource: "https://other.example.org/mcp" },
      { redirect: "https://other.example.org/cb" },
      { verifier: opaque() },
    ]) {
      expect(await exchange(store, { ...input, ...invalid })).toBeNull();
    }
    expect(
      db
        .prepare(
          "SELECT attempts,consumed_by FROM oauth_credentials WHERE hash=?",
        )
        .get(digest(input.token)),
    ).toEqual({ attempts: 1, consumed_by: null });
    expect(await exchange(store, input)).not.toBeNull();
  });
  it("rotates refresh tokens without expanding the issued ceiling and revokes on replay", async () => {
    const { db, store } = tokenFixture();
    const input = issueCode(db);
    db.exec(
      "UPDATE oauth_grants SET scope='analytics:read' WHERE id='everything'",
    );
    const token = await exchange(store, {
      ...input,
      scope: "analytics:read analysis:read",
    });
    expect(token?.scope).toBe("analytics:read");
    const refresh = {
      kind: "refresh" as const,
      clientId: "client",
      resource,
      token: token!.refresh_token!,
    };
    expect(
      await exchange(store, {
        ...refresh,
        scope: "analytics:read analysis:read",
      }),
    ).toBeNull();
    const next = await exchange(store, refresh);
    expect(next?.scope).toBe("analytics:read");
    expect(next!.refresh_token).not.toBe(token!.refresh_token);
    expect(
      await store.authenticate(next!.access_token, resource),
    ).not.toBeNull();
    expect(await exchange(store, refresh)).toBeNull();
    expect(await store.authenticate(next!.access_token, resource)).toBeNull();
    expect(await store.authenticate(token!.access_token, resource)).toBeNull();
  });
  it("enforces edit revision CAS, immediate shrink, and version invalidation", async () => {
    const { db, store } = tokenFixture();
    const input = issueCode(db);
    const snapshot = await store.lookup(input);
    expect(snapshot).not.toBeNull();
    db.exec(
      "UPDATE oauth_grants SET revision=revision+1,scope='analytics:read analysis:read' WHERE id='everything'",
    );
    expect(
      await store.consume(
        input,
        snapshot!,
        digest(opaque()),
        digest(opaque()),
        "analytics:read",
      ),
    ).toBe(0);
    const token = await exchange(store, input);
    expect(token?.scope).toBe("analytics:read analysis:read");
    const identity = await store.authenticate(token!.access_token, resource);
    const resolver = store.resolver(identity!);
    db.exec(
      "UPDATE oauth_grants SET revision=revision+1,scope='analytics:read',access_mode='sites' WHERE id='everything'; INSERT INTO oauth_grant_sites VALUES('everything','a1','a')",
    );
    expect(await resolver.resolveSite("b1")).toBeNull();
    expect(await resolver.resolveSite("a1")).toMatchObject({
      scopes: ["analytics:read"],
    });
    expect(
      await store.authenticate(token!.access_token, resource),
    ).toMatchObject({ scopes: ["analytics:read"] });
    db.exec(
      "UPDATE oauth_grants SET version=version+1,revision=revision+1 WHERE id='everything'",
    );
    expect(await store.authenticate(token!.access_token, resource)).toBeNull();
    expect(await resolver.resolveSite("a1")).toBeNull();
    expect(
      await exchange(store, {
        kind: "refresh",
        clientId: "client",
        resource,
        token: token!.refresh_token!,
      }),
    ).toBeNull();
    const newToken = await exchange(store, issueCode(db));
    await store.revoke("client", token!.access_token);
    expect(
      await store.authenticate(newToken!.access_token, resource),
    ).not.toBeNull();
    await store.revoke("client", newToken!.access_token);
    expect(
      await store.authenticate(newToken!.access_token, resource),
    ).toBeNull();
  });
  it("keeps dynamic grants usable when a team has no sites without widening explicit site access", async () => {
    const { db, store } = tokenFixture();
    const token = await exchange(store, issueCode(db));
    expect(token).not.toBeNull();
    db.exec("DELETE FROM sites WHERE team_id IN ('a','b')");
    const identity = await store.authenticate(token!.access_token, resource);
    expect(identity).not.toBeNull();
    const resolver = store.resolver(identity!);
    expect((await resolver.listTeams()).items.map((t) => t.id)).toEqual([
      "a",
      "b",
    ]);
    expect((await resolver.listSites()).items).toEqual([]);
    expect(await resolver.resolveTeam("a")).toMatchObject({ siteIds: [] });
    expect(await resolver.resolveSite("c1")).toBeNull();
    expect(await resolver.resolveSite("a1")).toBeNull();
    expect(await exchange(store, issueCode(db, "explicit"))).toBeNull();
    expect(await exchange(store, issueCode(db, "selected"))).not.toBeNull();
    db.exec(
      "INSERT INTO sites(id,team_id,name,domain) VALUES('a3','a','A3','a3.example.org')",
    );
    expect(await resolver.resolveTeam("a")).toMatchObject({ siteIds: ["a3"] });
  });

  it("rejects inaccessible and expired grants, stale epochs and disabled clients", async () => {
    const { db, store } = tokenFixture();
    expect(await exchange(store, issueCode(db, "empty-sites"))).toBeNull();
    expect(await exchange(store, issueCode(db, "empty-teams"))).toBeNull();
    const input = issueCode(db);
    const token = await exchange(store, input);
    expect(token).not.toBeNull();
    const wrongEpoch = new UserOAuthStore(store.db, "stale");
    expect(
      await wrongEpoch.authenticate(token!.access_token, resource),
    ).toBeNull();
    expect(await exchange(wrongEpoch, issueCode(db))).toBeNull();
    db.exec("DELETE FROM team_members WHERE user_id='u'");
    expect(await store.authenticate(token!.access_token, resource)).toBeNull();
    expect(await exchange(store, issueCode(db))).toBeNull();
    db.exec(
      "INSERT INTO team_members(team_id,user_id,role) VALUES('a','u','owner'); UPDATE oauth_clients SET disabled=1 WHERE id='client'",
    );
    expect(await store.authenticate(token!.access_token, resource)).toBeNull();
    db.exec(
      "UPDATE oauth_clients SET disabled=0 WHERE id='client'; UPDATE oauth_grants SET expires_at=unixepoch()-1 WHERE id='everything'",
    );
    expect(await store.authenticate(token!.access_token, resource)).toBeNull();
  });
  it("does not issue refresh for code-only clients or grant system access to a non-admin", async () => {
    const { db, store } = tokenFixture();
    db.exec("UPDATE oauth_clients SET allow_refresh=0 WHERE id='client'");
    const token = await exchange(store, {
      ...issueCode(db),
      scope: "analytics:read system:read",
    });
    expect(token).not.toBeNull();
    expect(token?.refresh_token).toBeUndefined();
    expect(token?.scope.split(" ")).not.toContain("system:read");
    db.exec("UPDATE users SET system_role='admin' WHERE id='u'");
    const identity = await store.authenticate(token!.access_token, resource);
    expect(identity?.scopes).not.toContain("system:read");
    expect(
      await store.resolver(identity!).resolveSite("a1", ["system:read"]),
    ).toBeNull();
  });

  it("dispatches real MCP HTTP tool calls across teams with the original shared budget", async () => {
    const { db, store } = tokenFixture();
    const token = await exchange(store, issueCode(db));
    expect(token).not.toBeNull();
    const env = {
      DB: createSqliteD1Database(db),
      MAIN_SECRET: "mcp-pagination-fixture-only",
    } as Env;
    const issuer = resource.slice(0, -4);
    const rpc = async (
      method: string,
      params: Record<string, unknown>,
      bearer = token!.access_token,
    ) => {
      const version = "2026-07-28";
      const response = await mcp(
        new Request(resource, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "Mcp-Method": method,
            "Mcp-Protocol-Version": version,
            authorization: "Bearer " + bearer,
            ...(params.name ? { "Mcp-Name": String(params.name) } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: {
              ...params,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": version,
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": {
                  name: "v2-test",
                  version: "1",
                },
              },
            },
          }),
        }),
        env,
        store,
        issuer,
        () => {},
      );
      const body = (await response.json()) as {
        result?: {
          isError?: boolean;
          content?: { text?: string }[];
          tools?: { name: string }[];
        };
      };
      return {
        status: response.status,
        body: { ...body, result: body.result && withPayload(body.result) },
      };
    };
    const call = (name: string, args: Record<string, unknown>) =>
      rpc("tools/call", { name, arguments: args });
    const ctx = await call("get_context", {});
    expect(ctx.body.result?.payload).toMatchObject({
      authentication: "oauth",
      accessMode: "all",
    });
    expect(ctx.body.result?.payload).not.toHaveProperty("teamId");
    const list = await rpc("tools/list", {});
    expect(
      list.body.result?.tools?.some((t) => t.name === "save_resource"),
    ).toBe(true);
    const teams = await call("discover", { type: "team", limit: 1 });
    expect(teams.body.result?.payload).toMatchObject({
      teams: [{ id: "a" }],
      cursor: "a",
      hasMore: true,
    });
    const sitePage = await call("discover", { type: "site", limit: 1 });
    const cursor = sitePage.body.result?.payload?.cursor;
    expect(typeof cursor).toBe("string");
    expect(sitePage.body.result?.payload).toMatchObject({
      sites: [{ id: "a1" }],
      hasMore: true,
    });
    const nextPage = await call("discover", { type: "site", limit: 1, cursor });
    expect(nextPage.body.result?.payload).toMatchObject({
      sites: [{ id: "a2" }],
    });
    const changedSearch = await call("discover", {
      type: "site",
      search: "B1",
      limit: 1,
      cursor,
    });
    expect(changedSearch.body.result).toMatchObject({
      isError: true,
      payload: { code: "invalid_cursor", retryable: false },
    });
    db.exec(
      "UPDATE oauth_grants SET revision=revision+1 WHERE id='everything'",
    );
    const staleRevision = await call("discover", {
      type: "site",
      limit: 1,
      cursor,
    });
    expect(staleRevision.body.result).toMatchObject({
      isError: true,
      payload: { code: "invalid_cursor" },
    });
    const sites = await call("discover", { type: "site", search: "B1" });
    expect(sites.body.result?.payload).toMatchObject({
      everySite: {
        teamId: "b",
        scopes: [
          "analytics:read",
          "analysis:read",
          "site:read",
          "tracking:read",
        ],
      },
      sites: [{ id: "b1" }],
      hasMore: false,
    });
    // Two teams, two roles: each site says what it allows.
    const mixed = (await call("discover", { type: "site" })).body.result
      ?.payload;
    expect(mixed).not.toHaveProperty("everySite");
    expect(mixed.sites).toMatchObject([
      { id: "a1", teamId: "a", scopes: expect.any(Array) },
      { id: "a2", teamId: "a", scopes: expect.any(Array) },
      { id: "b1", teamId: "b", scopes: expect.any(Array) },
      { id: "b2", teamId: "b", scopes: expect.any(Array) },
    ]);
    expect(
      (await call("discover", { type: "site", teamId: "a" })).body.result
        ?.payload,
    ).toMatchObject({
      sites: [{ id: "a1" }, { id: "a2" }],
      hasMore: false,
    });
    expect(
      (await call("discover", { type: "site", teamId: "c" })).body.result
        ?.payload,
    ).toMatchObject({
      sites: [],
      hasMore: false,
    });
    const query = (id: string, type: "site" | "team" = "site") => ({
      type: "traffic",
      mode: "validate",
      subject: { type, id },
    });
    for (const id of ["a1", "b1"]) {
      const result = await call("query", query(id));
      expect(result.body.result?.payload).toMatchObject({
        executed: false,
        operation: "overview",
      });
    }
    expect((await call("query", query("c1"))).body.result?.isError).toBe(true);
    const metricCatalog = await call("discover", {
      type: "metric",
      queryType: "traffic.breakdown",
      subject: { type: "site", id: "a1" },
    });
    expect(metricCatalog.body.result?.payload).toMatchObject({
      items: [{ id: "views" }, { id: "sessions" }, { id: "visitors" }],
    });
    const teamMetrics = await call("discover", {
      type: "metric",
      queryType: "performance.summary",
      subject: { type: "team", id: "a" },
    });
    expect(teamMetrics.body.result?.payload).toMatchObject({
      items: [],
    });
    expect(
      (
        await call("discover", {
          type: "metric",
          queryType: "explore",
          source: "visit",
          subject: { type: "site", id: "c1" },
        })
      ).body.result?.isError,
    ).toBe(true);
    const breakdown = {
      type: "traffic",
      view: "breakdown",
      subject: { type: "site", id: "a1" },
      mode: "validate",
      compareTo: { timeRange: { kind: "preset", preset: "last_7_days" } },
      params: {
        dimension: "geo.country",
        metrics: ["views", "sessions", "visitors"],
      },
    };
    expect((await call("query", breakdown)).body.result?.payload).toMatchObject(
      { executed: false },
    );
    const unsupportedMetric = await call("query", {
      ...breakdown,
      params: { ...breakdown.params, metrics: ["bounceRate"] },
    });
    expect(unsupportedMetric.body.result).toMatchObject({
      isError: true,
      payload: {
        code: "invalid_params",
        issues: [{ path: ["params", "metrics", 0] }],
      },
    });
    const dashboardInvalid = await call("discover", {
      type: "resource",
      resourceType: "dashboard",
      limit: "invalid",
    });
    expect(dashboardInvalid.body.result?.isError).toBe(true);
    expect(dashboardInvalid.body.result).not.toHaveProperty(
      "structuredContent",
    );
    const dashboardWithoutSubject = await call("discover", {
      type: "resource",
      resourceType: "dashboard",
    });
    expect(dashboardWithoutSubject.body.result?.isError).toBe(true);
    expect(dashboardWithoutSubject.body.result).not.toHaveProperty(
      "structuredContent",
    );
    expect(JSON.stringify(dashboardWithoutSubject.body.result)).toContain(
      "unsupported_subject",
    );
    expect(JSON.stringify(dashboardWithoutSubject.body.result)).not.toContain(
      "retryable",
    );
    const invalidOuter = await call("query", {
      ...query("a1"),
      mode: "not_a_mode",
    });
    expect(invalidOuter.body.result).toMatchObject({
      isError: true,
      payload: {
        code: "invalid_params",
        issues: [{ path: ["mode"] }],
      },
    });
    expect(JSON.stringify(invalidOuter.body)).not.toContain("not_a_mode");
    const realtime = await call("query", {
      ...query("a1"),
      type: "realtime",
      mode: "explain",
      timeRange: {
        kind: "absolute",
        from: "2020-01-01T00:00:00Z",
        to: "2020-01-02T00:00:00Z",
      },
    });
    expect(realtime.body.result?.payload).toMatchObject({
      executed: false,
      ignoredParameters: ["timeRange"],
      observationWindowMs: 300_000,
    });
    expect(realtime.body.result?.payload).not.toHaveProperty("range");
    const missingDimension = await call("query", {
      type: "traffic",
      view: "breakdown",
      subject: { type: "site", id: "a1" },
      mode: "validate",
    });
    expect(missingDimension.body.result?.isError).toBe(true);
    const writes = await call("save_resource", {
      subject: { type: "site", id: "b1" },
      type: "goal",
      action: "create",
      dryRun: true,
      data: {},
    });
    expect(writes.body.result?.isError).toBe(true);
    const result = await call("query_batch", {
      queries: [
        { id: "a", ...query("a", "team") },
        { id: "b", ...query("b1") },
        { id: "c", ...query("c1") },
      ],
    });
    expect(result.body.result?.payload).toMatchObject({
      partial: true,
      results: [
        { id: "a", ok: true },
        { id: "b", ok: true },
        { id: "c", ok: false },
      ],
    });
    const invalidBatch = await call("query_batch", {
      queries: [
        { id: "valid", ...query("a1") },
        { id: "bad", ...query("a1"), params: { unexpected: true } },
        { id: "denied", ...query("c1") },
      ],
    });
    expect(invalidBatch.body.result?.payload).toMatchObject({
      partial: true,
      results: [
        { id: "valid", ok: true },
        {
          id: "bad",
          ok: false,
          error: "invalid_params",
          help: { topic: "query", item: "traffic.summary", detail: "schema" },
        },
        { id: "denied", ok: false, error: "unavailable" },
      ],
    });
    const teamSitesQuery = {
      type: "traffic",
      view: "sites",
      mode: "validate",
      subject: { type: "team", id: "a" },
    };
    const withoutTrend = await call("query", teamSitesQuery);
    expect(withoutTrend.body.result?.payload).toMatchObject({
      executed: false,
      params: { limit: 20 },
    });
    expect(withoutTrend.body.result?.payload).not.toHaveProperty(
      "params.interval",
    );
    const withTrend = await call("query", {
      ...teamSitesQuery,
      params: { interval: "week" },
    });
    expect(withTrend.body.result?.payload).toMatchObject({
      executed: false,
      params: { interval: "week", limit: 20 },
    });
    const invalidZone = await call("query", {
      ...query("a1"),
      timeRange: { kind: "preset", preset: "today", timeZone: "Mars/Olympus" },
    });
    expect(invalidZone.body.result?.isError).toBe(true);
    db.exec(
      "INSERT INTO teams(id,name,slug,owner_user_id) VALUES('empty','Empty','empty','u'); INSERT INTO team_members(team_id,user_id,role) VALUES('empty','u','owner')",
    );
    expect(
      (await call("discover", { type: "team", search: "Empty" })).body.result
        ?.payload,
    ).toMatchObject({
      teams: [{ id: "empty" }],
    });
    const empty = await call("query", {
      type: "traffic",
      view: "sites",
      subject: { type: "team", id: "empty" },
    });
    expect(empty.body.result?.payload).toMatchObject({
      data: { items: [], pagination: { hasMore: false } },
    });
    // Every comparison costs four units; across two teams the fourth is rejected.
    const heavy = [0, 1, 2, 3].map((i) => ({
      id: "q" + i,
      type: "traffic",
      view: "sites",
      mode: "validate",
      subject: { type: "team", id: i % 2 ? "b" : "a" },
    }));
    const limited = await call("query_batch", { queries: heavy });
    expect(limited.body.result?.payload).toMatchObject({
      partial: true,
      results: [
        { ok: true },
        { ok: true },
        { ok: true },
        {
          ok: false,
          error: "budget_exceeded",
          recovery: expect.any(String),
          help: { topic: "query_batch", detail: "full" },
        },
      ],
    });
    db.exec("DELETE FROM team_members WHERE team_id='b' AND user_id='u'");
    expect((await call("query", query("b1"))).body.result?.isError).toBe(true);
    db.exec(
      "UPDATE oauth_grants SET revoked_at=unixepoch() WHERE id='everything'",
    );
    const revoked = await mcp(
      new Request(resource, {
        method: "POST",
        headers: { authorization: "Bearer " + token!.access_token },
      }),
      env,
      store,
      issuer,
      () => {},
    );
    expect(revoked.status).toBe(401);
  });

  it("rejects legacy REST OAuth grants at token exchange", async () => {
    const { db, store } = tokenFixture();
    const api = resource.replace("/mcp", "/api/v1");
    db.prepare(
      "INSERT INTO oauth_grants(id,client_id,user_id,resource,redirect_uri,scope,access_mode,expires_at) VALUES('api-all','client','u',?,'https://client.example.org/cb','analytics:read','all',unixepoch()+3600)",
    ).run(api);
    expect(await exchange(store, issueCode(db, "api-all", api))).toBeNull();
    expect(await exchange(store, issueCode(db))).not.toBeNull();
  });
});

describe("V2 consent creation and editing", () => {
  function pending(db: DatabaseSync, overrides: Record<string, unknown> = {}) {
    const handle = opaque(),
      verifier = opaque();
    db.prepare(
      "INSERT INTO oauth_consents(hash,client_id,user_id,session_hash,request_json,expires_at) VALUES(?,'client','u','session',?,unixepoch()+600)",
    ).run(
      digest(handle),
      JSON.stringify({
        requested: allScopes,
        redirect: "https://client.example.org/cb",
        challenge: digest(verifier),
        resource,
        state: "state",
        ...overrides,
      }),
    );
    return { handle, verifier };
  }
  const basic = "analytics:read";
  function setup() {
    const { db } = fixture();
    const runtime = createDatabaseRuntime(createSqliteD1Database(db));
    return {
      db,
      service: new UserGrantService(
        runtime,
        "https://instance.example.org",
        "epoch",
      ),
      store: new UserOAuthStore(runtime, "epoch"),
    };
  }
  it("creates each scope mode with a session-bound single-use consent and exchanges its code", async () => {
    const { db, service, store } = setup();
    for (const access of [
      { mode: "sites", ids: ["a1", "b1"] },
      { mode: "teams", ids: ["a", "b"] },
      { mode: "all", ids: [] },
    ] as const) {
      const { handle, verifier } = pending(db);
      const selection = {
        access: { mode: access.mode, ids: [...access.ids] },
        scope: basic,
      };
      expect(
        await service.consent("other", "session", handle, selection),
      ).toBeNull();
      expect(await service.consent("u", "wrong", handle, selection)).toBeNull();
      const result = await service.consent("u", "session", handle, selection);
      expect(result).not.toBeNull();
      expect(
        await service.consent("u", "session", handle, selection),
      ).toBeNull();
      const url = new URL(result!.redirect);
      expect(url.searchParams.get("state")).toBe("state");
      const token = await exchange(store, {
        kind: "code",
        clientId: "client",
        resource,
        token: url.searchParams.get("code")!,
        verifier,
        redirect: "https://client.example.org/cb",
      });
      expect(token).not.toBeNull();
      const identity = await store.authenticate(token!.access_token, resource);
      expect(identity?.accessMode).toBe(access.mode);
      const resolver = store.resolver(identity!);
      expect(await resolver.resolveSite("a1")).not.toBeNull();
      expect(await resolver.resolveSite("b1")).not.toBeNull();
      expect(await resolver.resolveSite("c1")).toBeNull();
    }
  });
  it("rejects invalid choices, unauthorized sites, role escalation and excessive scopes without consuming consent", async () => {
    const { db, service } = setup();
    const { handle } = pending(db, {
      requested: "analytics:read analysis:read analysis:write",
    });
    for (const selection of [
      { access: { mode: "sites", ids: [] }, scope: basic },
      { access: { mode: "all", ids: ["a"] }, scope: basic },
      { access: { mode: "sites", ids: ["a1", "c1"] }, scope: basic },
      { access: { mode: "teams", ids: ["a", "c"] }, scope: basic },
      {
        access: { mode: "sites", ids: ["b1"] },
        scope: "analytics:read analysis:read analysis:write",
      },
      { access: { mode: "all", ids: [] }, scope: "analytics:read system:read" },
      {
        access: { mode: "all", ids: [] },
        scope: "analytics:read journey:read",
      },
    ] as GrantSelection[]) {
      expect(
        await service.consent("u", "session", handle, selection),
      ).toBeNull();
      expect(
        db
          .prepare("SELECT decision_id FROM oauth_consents WHERE hash=?")
          .get(digest(handle))?.decision_id,
      ).toBeNull();
    }
    const deny = await service.consent("u", "session", handle, null);
    expect(new URL(deny!.redirect).searchParams.get("error")).toBe(
      "access_denied",
    );
    expect(deny?.grantId).toBeNull();
  });
  it("lets DCR connections gain owner-approved permissions without a new token", async () => {
    const { db, service, store } = setup();
    db.exec(
      "UPDATE oauth_clients SET registration='dynamic',allowed_scope='analytics:read' WHERE id='client'",
    );
    const { handle, verifier } = pending(db, { requested: basic });
    const details = await service.consentDetails("u", "session", handle);
    expect(details).toMatchObject({
      allowedScopes: supported,
      requestedScopes: [basic],
    });
    const grant = await service.consent("u", "session", handle, {
      access: { mode: "sites", ids: ["a1"] },
      scope: basic + " analysis:read",
    });
    expect(grant).not.toBeNull();
    const token = await exchange(store, {
      kind: "code",
      clientId: "client",
      resource,
      token: new URL(grant!.redirect).searchParams.get("code")!,
      verifier,
      redirect: "https://client.example.org/cb",
      scope: basic,
    });
    expect(token?.scope).toBe(connectionScope);
    const identity = await store.authenticate(token!.access_token, resource);
    expect(identity?.scopes).toEqual([basic, "analysis:read"]);
    expect(
      await store.resolver(identity!).resolveSite("a1", ["analysis:read"]),
    ).not.toBeNull();
    expect(
      await store.resolver(identity!).resolveSite("a1", ["analysis:write"]),
    ).toBeNull();
    expect(await service.grantDetails("u", grant!.grantId!)).toMatchObject({
      allowedScopes: supported,
    });
    const edit = {
      id: grant!.grantId!,
      revision: 1,
      access: { mode: "sites" as const, ids: ["a1"] },
      scope: basic + " analysis:read analysis:write",
      confirmExpansion: false,
    };
    expect(await service.edit("u", edit)).toMatchObject({
      status: "confirmation_required",
    });
    expect(
      await service.edit("u", { ...edit, confirmExpansion: true }),
    ).toMatchObject({ status: "ok", reconnect: false });
    expect(
      (await store.authenticate(token!.access_token, resource))?.scopes,
    ).toEqual([basic, "analysis:read", "analysis:write"]);
    expect(
      await store
        .resolver((await store.authenticate(token!.access_token, resource))!)
        .resolveSite("a1", ["analysis:write"]),
    ).not.toBeNull();
    const refresh = {
      kind: "refresh" as const,
      clientId: "client",
      resource,
      token: token!.refresh_token!,
    };
    expect(await exchange(store, { ...refresh, scope: edit.scope })).toBeNull();
    expect((await exchange(store, refresh))?.scope).toBe(connectionScope);
    expect(await service.grantDetails("u", edit.id)).toMatchObject({
      scope: edit.scope,
      authorizationModel: "dynamic",
      access: edit.access,
    });
    expect(
      db
        .prepare("SELECT allowed_scope FROM oauth_clients WHERE id='client'")
        .get()?.allowed_scope,
    ).toBe(basic);
  });
  it("still enforces an administrator's manual scope ceiling", async () => {
    const { db, service } = setup();
    db.exec(
      "UPDATE oauth_clients SET allowed_scope='analytics:read' WHERE id='client'",
    );
    const { handle } = pending(db, {
      requested: "analytics:read analysis:read",
    });
    expect(await service.consentDetails("u", "session", handle)).toMatchObject({
      allowedScopes: [basic],
      requestedScopes: [basic, "analysis:read"],
    });
    expect(
      await service.consent("u", "session", handle, {
        access: { mode: "sites", ids: ["a1"] },
        scope: basic + " analysis:read",
      }),
    ).toBeNull();
    const result = await service.consent("u", "session", handle, {
      access: { mode: "sites", ids: ["a1"] },
      scope: basic,
    });
    expect(result).not.toBeNull();
    expect(
      await service.edit("u", {
        id: result!.grantId!,
        revision: 1,
        access: { mode: "sites", ids: ["a1"] },
        scope: basic + " analysis:read",
        confirmExpansion: true,
      }),
    ).toMatchObject({ status: "invalid" });
  });
  it("shrinks scopes and access without rotating tokens and requires confirmation on expansion", async () => {
    const { db, service, store } = setup();
    const { handle, verifier } = pending(db);
    const grant = await service.consent("u", "session", handle, {
      access: { mode: "teams", ids: ["a", "b"] },
      scope: "analytics:read analysis:read",
    });
    const id = grant!.grantId!;
    const token = await exchange(store, {
      kind: "code",
      clientId: "client",
      resource,
      token: new URL(grant!.redirect).searchParams.get("code")!,
      verifier,
      redirect: "https://client.example.org/cb",
    });
    expect(token).not.toBeNull();
    const edit = {
      id,
      revision: 1,
      access: { mode: "sites" as const, ids: ["a1", "b1"] },
      scope: basic,
      confirmExpansion: false,
    };
    expect(await service.edit("other", edit)).toMatchObject({
      status: "not_found",
    });
    expect(await service.edit("u", edit)).toEqual({
      status: "ok",
      revision: 2,
      reconnect: false,
    });
    const identity = await store.authenticate(token!.access_token, resource);
    expect(identity?.scopes).toEqual([basic]);
    expect(await store.resolver(identity!).resolveSite("a2")).toBeNull();
    expect(await service.edit("u", edit)).toMatchObject({ status: "conflict" });
    const expanded = {
      ...edit,
      revision: 2,
      access: { mode: "all" as const, ids: [] },
    };
    expect(await service.edit("u", expanded)).toEqual({
      status: "confirmation_required",
    });
    expect(
      await store.authenticate(token!.access_token, resource),
    ).not.toBeNull();
    expect(
      await service.edit("u", { ...expanded, confirmExpansion: true }),
    ).toEqual({
      status: "ok",
      revision: 3,
      reconnect: false,
    });
    const live = await store.authenticate(token!.access_token, resource);
    expect(live?.scopes).toEqual([basic]);
    expect(live?.accessMode).toBe("all");
    expect(await store.resolver(live!).resolveSite("a2")).not.toBeNull();
    expect(await store.resolver(live!).resolveSite("c1")).toBeNull();
    expect(
      (
        await exchange(store, {
          kind: "refresh",
          clientId: "client",
          resource,
          token: token!.refresh_token!,
        })
      )?.scope,
    ).toBe(connectionScope);
    expect(
      db.prepare("SELECT * FROM oauth_grant_sites WHERE grant_id=?").all(id),
    ).toEqual([]);
  });
  async function approved(access: GrantSelection["access"], scope = basic) {
    const context = setup();
    const { handle, verifier } = pending(context.db);
    const grant = await context.service.consent("u", "session", handle, {
      scope,
      access,
    });
    const code = {
      kind: "code" as const,
      clientId: "client",
      resource,
      token: new URL(grant!.redirect).searchParams.get("code")!,
      verifier,
      redirect: "https://client.example.org/cb",
    };
    const id = grant!.grantId!;
    const edit = (
      revision: number,
      requested: GrantSelection["access"],
      scope = basic,
    ) =>
      context.service.edit("u", {
        id,
        revision,
        access: requested,
        scope,
        confirmExpansion: true,
      });
    return { ...context, code, id, edit };
  }
  it("changes scopes, resources and access modes on a live token, including an empty selection", async () => {
    const one = { mode: "sites" as const, ids: ["a1"] };
    const { store, code, edit, db, id, service } = await approved(one);
    const pair = await exchange(store, code);
    const auth = () => store.authenticate(pair!.access_token, resource);
    const resolved = store.resolver((await auth())!);
    const expanded = basic + " analysis:read analysis:write";
    expect(
      await edit(1, { mode: "teams", ids: ["a", "b"] }, expanded),
    ).toMatchObject({ status: "ok", reconnect: false });
    expect(await resolved.resolveSite("a2", ["analysis:write"])).not.toBeNull();
    expect(await resolved.resolveSite("b1", ["analysis:write"])).toBeNull();
    expect(await resolved.resolveSite("b1")).not.toBeNull();
    expect(await resolved.resolveSite("c1")).toBeNull();
    expect((await auth())?.scopes).toContain("analysis:write");
    expect(await edit(2, { mode: "sites", ids: ["a2"] })).toMatchObject({
      status: "ok",
    });
    expect(await resolved.resolveSite("a1")).toBeNull();
    expect(await resolved.resolveSite("a2", ["analysis:write"])).toBeNull();
    expect(await edit(3, { mode: "sites", ids: [] })).toMatchObject({
      status: "ok",
    });
    expect(await auth()).not.toBeNull();
    expect(await resolved.resolveSite("a2")).toBeNull();
    const rotated = await exchange(store, {
      kind: "refresh",
      clientId: "client",
      resource,
      token: pair!.refresh_token!,
    });
    expect(rotated?.scope).toBe(connectionScope);
    expect(await edit(4, one, expanded)).toMatchObject({ status: "ok" });
    expect(await resolved.resolveSite("a1", ["analysis:write"])).not.toBeNull();
    expect(
      (await store.authenticate(rotated!.access_token, resource))?.scopes,
    ).toContain("analysis:write");
    db.exec("UPDATE sites SET team_id='b' WHERE id='a1'");
    expect(await resolved.resolveSite("a1")).toBeNull();
    expect(await auth()).not.toBeNull();
    expect(await service.grantDetails("u", id)).toMatchObject({
      authorizationModel: "dynamic",
      scope: expanded,
    });
    expect(
      db
        .prepare("SELECT version,revision FROM oauth_grants WHERE id=?")
        .get(id),
    ).toEqual({ version: 1, revision: 5 });
  });

  it("preserves explicit credential narrowing while allowing owner-approved legacy conversion", async () => {
    const { store, code, edit, db, id, service } = await approved(
      { mode: "teams", ids: ["a"] },
      basic + " analysis:read",
    );
    // Recreate the exact pre-migration legacy code format.
    db.prepare(
      "UPDATE oauth_grants SET authorization_model='legacy' WHERE id=?",
    ).run(id);
    db.prepare(
      "UPDATE oauth_credentials SET issued_scope=NULL WHERE grant_id=?",
    ).run(id);
    const pair = await exchange(store, code);
    expect(pair?.scope).toBe(basic + " analysis:read");
    const refresh = {
      kind: "refresh" as const,
      clientId: "client",
      resource,
      token: pair!.refresh_token!,
    };
    const narrowed = await exchange(store, { ...refresh, scope: basic });
    expect(narrowed?.scope).toBe(basic);
    const selection = {
      id,
      revision: 1,
      scope: basic + " analysis:read analysis:write",
      access: { mode: "sites" as const, ids: ["a2"] },
    };
    expect(
      await service.edit(
        "u",
        selection as Parameters<UserGrantService["edit"]>[1],
      ),
    ).toMatchObject({ status: "confirmation_required" });
    expect(await edit(1, selection.access, selection.scope)).toMatchObject({
      status: "ok",
      reconnect: false,
    });
    expect(
      (await store.authenticate(pair!.access_token, resource))?.scopes,
    ).toContain("analysis:write");
    const restricted = (await store.authenticate(
      narrowed!.access_token,
      resource,
    ))!;
    expect(restricted.scopes).toEqual([basic]);
    expect(
      await store.resolver(restricted).resolveSite("a2", ["analysis:write"]),
    ).toBeNull();
    expect(await store.resolver(restricted).resolveSite("a2")).not.toBeNull();
    const nextRefresh = { ...refresh, token: narrowed!.refresh_token! };
    expect(
      await exchange(store, {
        ...nextRefresh,
        scope: basic + " analysis:read",
      }),
    ).toBeNull();
    const next = await exchange(store, nextRefresh);
    expect(next?.scope).toBe(basic);
    expect(
      (await store.authenticate(next!.access_token, resource))?.scopes,
    ).toEqual([basic]);
  });

  it("preserves legacy authorization-code scope through explicit conversion and rejects stale exchanges", async () => {
    const { store, code, edit, db, id } = await approved({
      mode: "sites",
      ids: ["a1"],
    });
    db.prepare(
      "UPDATE oauth_grants SET authorization_model='legacy' WHERE id=?",
    ).run(id);
    db.prepare(
      "UPDATE oauth_credentials SET issued_scope=NULL WHERE grant_id=?",
    ).run(id);
    const stale = await store.lookup(code);
    expect(
      await edit(1, { mode: "all", ids: [] }, basic + " analysis:read"),
    ).toMatchObject({ status: "ok" });
    expect(await store.consume(code, stale!, opaque(), opaque(), basic)).toBe(
      0,
    );
    const pair = await exchange(store, code);
    expect(pair?.scope).toBe(basic);
    const auth = (await store.authenticate(pair!.access_token, resource))!;
    expect(auth.scopes).toEqual([basic, "analysis:read"]);
    expect(await store.resolver(auth).resolveSite("a2")).not.toBeNull();
    expect(await exchange(store, code)).toBeNull();
    expect(await store.authenticate(pair!.access_token, resource)).toBeNull();
  });

  it("prevents stale concurrent mutations from changing the winning edit's selection", async () => {
    const { db } = setup();
    const runtime = createDatabaseRuntime(createSqliteD1Database(db));
    let tail: Promise<unknown> = Promise.resolve();
    // D1 batches are serialized transactions. The in-memory adapter yields
    // between statements, so serialize only batch commits, not the reads.
    const service = new UserGrantService(
      {
        ...runtime,
        batch(statements) {
          const next = tail.then(() => runtime.batch(statements));
          tail = next.catch(() => {});
          return next;
        },
      },
      "https://instance.example.org",
      "epoch",
    );
    const common = {
      id: "everything",
      revision: 1,
      scope: basic,
      confirmExpansion: true,
    };
    const results = await Promise.all([
      service.edit("u", { ...common, access: { mode: "sites", ids: ["a1"] } }),
      service.edit("u", { ...common, access: { mode: "sites", ids: ["b1"] } }),
    ]);
    expect(results.filter((r) => r.status === "ok")).toHaveLength(1);
    const winner = results[0].status === "ok" ? "a1" : "b1";
    expect(
      db
        .prepare(
          "SELECT site_id FROM oauth_grant_sites WHERE grant_id='everything'",
        )
        .all(),
    ).toEqual([{ site_id: winner }]);
    expect(
      db
        .prepare(
          "SELECT revision,version FROM oauth_grants WHERE id='everything'",
        )
        .get(),
    ).toEqual({ revision: 2, version: 1 });
  });

  it("exposes only session-bound React consent data and owner-only edits", async () => {
    const { db, service } = setup();
    db.exec(
      "UPDATE users SET username='test' WHERE id='u'; UPDATE users SET username='other' WHERE id='other'",
    );
    const env = {
      DB: createSqliteD1Database(db),
      MAIN_SECRET: opaque(),
    } as Env;
    const userToken = await createSessionToken(env, {
      id: "u",
      name: null,
      username: "test",
      passwordHash: null,
      systemRole: "user",
    });
    const otherToken = await createSessionToken(env, {
      id: "other",
      name: null,
      username: "other",
      passwordHash: null,
      systemRole: "user",
    });
    const { handle } = pending(db);
    db.prepare("UPDATE oauth_consents SET session_hash=? WHERE hash=?").run(
      digest(userToken),
      digest(handle),
    );
    const origin = "https://instance.example.org";
    const call = (
      kind: "consent" | "edit",
      query: string,
      token: string | null = userToken,
      payload?: unknown,
      from = origin,
    ) =>
      userGrantApi(
        new Request(origin + "/oauth/" + kind + query, {
          method: payload === undefined ? "GET" : "POST",
          headers: {
            ...(token ? { cookie: "if_session=" + token } : {}),
            ...(payload !== undefined
              ? { origin: from, "content-type": "application/json" }
              : {}),
          },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        }),
        env,
        service,
        kind,
      );
    expect((await call("consent", "?handle=" + handle, null)).status).toBe(401);
    expect(
      (await call("consent", "?handle=" + handle, otherToken)).status,
    ).toBe(404);
    const page = await call("consent", "?handle=" + handle);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const info = await page.json();
    expect(info).toMatchObject({
      name: "Client",
      host: "client.example.org",
      resource,
      account: "test",
    });
    for (const key of ["state", "challenge", "redirect", "request_json"])
      expect(info).not.toHaveProperty(key);
    expect(
      await (
        await call("consent", "?handle=" + handle + "&kind=sites&q=B1")
      ).json(),
    ).toMatchObject({ items: [{ id: "b1", teamId: "b" }], next: null });
    expect(
      await (await call("consent", "?handle=" + handle + "&kind=teams")).json(),
    ).toMatchObject({ items: [{ id: "a" }, { id: "b" }] });
    const payload = {
      handle,
      decision: "approve",
      selection: { access: { mode: "sites", ids: ["a1"] }, scope: basic },
    };
    expect(
      (
        await call(
          "consent",
          "",
          userToken,
          payload,
          "https://other.example.org",
        )
      ).status,
    ).toBe(403);
    const approved = await call("consent", "", userToken, payload);
    expect(approved.status).toBe(200);
    expect(
      new URL(
        ((await approved.json()) as { redirect: string }).redirect,
      ).searchParams.has("code"),
    ).toBe(true);
    expect((await call("consent", "?handle=" + handle)).status).toBe(404);
    expect((await call("edit", "?id=explicit", otherToken)).status).toBe(404);
    const details = await call("edit", "?id=explicit");
    expect(await details.json()).toMatchObject({
      access: { mode: "sites", ids: ["a1", "b1"] },
      revision: 1,
      editable: true,
    });
    const edit = {
      id: "explicit",
      revision: 1,
      access: { mode: "sites", ids: ["a1"] },
      scope: basic,
      confirmExpansion: true,
    };
    expect((await call("edit", "", otherToken, edit)).status).toBe(404);
    expect(await (await call("edit", "", userToken, edit)).json()).toEqual({
      status: "ok",
      revision: 2,
      reconnect: false,
    });
    expect((await call("edit", "", userToken, edit)).status).toBe(409);
  });

  it("lists user-owned grants with accurate resource counts, filters before pagination and revokes only the owner's client", async () => {
    const { db, service } = setup();
    const store = new UserOAuthStore(service.db, "epoch");
    db.exec(
      "UPDATE users SET username='test' WHERE id='u'; UPDATE users SET username='other' WHERE id='other'",
    );
    const env = {
      DB: createSqliteD1Database(db),
      MAIN_SECRET: opaque(),
    } as Env;
    const userToken = await createSessionToken(env, {
      id: "u",
      name: null,
      username: "test",
      passwordHash: null,
      systemRole: "user",
    });
    const otherToken = await createSessionToken(env, {
      id: "other",
      name: null,
      username: "other",
      passwordHash: null,
      systemRole: "user",
    });
    const origin = "https://instance.example.org";
    const call = (
      q = "",
      token = userToken,
      payload?: Record<string, string>,
    ) =>
      manageUserGrants(
        new Request(origin + "/oauth/grants" + q, {
          method: payload ? "POST" : "GET",
          headers: {
            cookie: "if_session=" + token,
            ...(payload ? { origin } : {}),
          },
          ...(payload ? { body: new URLSearchParams(payload) } : {}),
        }),
        env,
        store,
        origin,
      );
    const { handle, verifier } = pending(db);
    const grant = await service.consent("u", "session", handle, {
      access: { mode: "all", ids: [] },
      scope: basic,
    });
    const token = await exchange(store, {
      kind: "code",
      clientId: "client",
      resource,
      token: new URL(grant!.redirect).searchParams.get("code")!,
      verifier,
      redirect: "https://client.example.org/cb",
    });
    expect(token).not.toBeNull();
    const listing = (await (await call("?status=active")).json()) as {
      grants: unknown[];
    };
    expect(listing.grants).toEqual([
      expect.objectContaining({
        id: grant!.grantId,
        access: { mode: "all", ids: [] },
        site_count: 4,
        team_count: 2,
        active: 1,
      }),
    ]);
    expect(await (await call("?team=c")).json()).toMatchObject({ grants: [] });
    expect(await (await call("?q=missing")).json()).toMatchObject({
      grants: [],
    });
    expect((await call("?resourceType=api")).status).toBe(400);
    expect(
      await (await call("?status=active", otherToken)).json(),
    ).toMatchObject({ grants: [] });
    db.exec(
      "INSERT INTO oauth_grants(id,client_id,user_id,resource,redirect_uri,scope,access_mode,expires_at) VALUES('other-grant','client','other','https://instance.example.org/mcp','https://client.example.org/cb','analytics:read','all',unixepoch()+3600)",
    );
    db.exec(
      "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<55) INSERT INTO oauth_grants(id,client_id,user_id,resource,redirect_uri,scope,access_mode,expires_at) SELECT 'page-'||n,'client','u','https://instance.example.org/mcp','https://client.example.org/cb','analytics:read','all',unixepoch()+3600 FROM seq",
    );
    const first = (await (await call("?status=inactive")).json()) as {
      grants: { id: string }[];
      next: number;
    };
    expect(first.grants).toHaveLength(50);
    expect(first.next).toBe(50);
    const second = (await (
      await call("?status=inactive&offset=50")
    ).json()) as { grants: { id: string }[]; next: null };
    expect(second.grants.length).toBeGreaterThan(0);
    expect(second.next).toBeNull();
    expect(
      second.grants.some((g) => first.grants.some((x) => x.id === g.id)),
    ).toBe(false);
    expect(
      (await call("", otherToken, { id: grant!.grantId!, mode: "client" }))
        .status,
    ).toBe(204);
    expect(
      await store.authenticate(token!.access_token, resource),
    ).not.toBeNull();
    expect(
      (await call("", userToken, { id: grant!.grantId!, mode: "client" }))
        .status,
    ).toBe(204);
    expect(await store.authenticate(token!.access_token, resource)).toBeNull();
    expect(
      db
        .prepare("SELECT revoked_at FROM oauth_grants WHERE id='other-grant'")
        .get()?.revoked_at,
    ).toBeNull();
  });

  it("begins React consent after a zero-write login continuation and completes the V2 protocol", async () => {
    const { db, service, store } = setup();
    db.exec("UPDATE users SET username='test' WHERE id='u'");
    const env = {
      DB: createSqliteD1Database(db),
      MAIN_SECRET: opaque(),
    } as Env;
    const origin = "https://instance.example.org";
    const verifier = opaque();
    const params = new URLSearchParams({
      client_id: "client",
      redirect_uri: "https://client.example.org/cb",
      response_type: "code",
      code_challenge_method: "S256",
      code_challenge: digest(verifier),
      resource,
      scope: basic,
      state: "state",
    });
    const path = "/authorize?" + params;
    const before = db.prepare("SELECT total_changes() AS n").get()?.n;
    const start = await beginUserConsent(
      new Request(origin + path + "&ignored=1", {
        headers: { "accept-language": "zh-CN" },
      }),
      env,
      store,
      origin,
    );
    expect(start.status).toBe(303);
    expect(db.prepare("SELECT total_changes() AS n").get()?.n).toBe(before);
    const login = new URL(start.headers.get("location")!);
    expect(login.pathname).toBe("/zh/login");
    const next = login.searchParams.get("next")!;
    expect(Object.fromEntries(new URL(next, origin).searchParams)).toEqual(
      Object.fromEntries(params),
    );
    const session = await createSessionToken(env, {
      id: "u",
      name: null,
      username: "test",
      passwordHash: null,
      systemRole: "user",
    });
    const cookie = "if_session=" + session;
    const page = await beginUserConsent(
      new Request(origin + next, {
        headers: { cookie, "accept-language": "zh-CN" },
      }),
      env,
      store,
      origin,
    );
    expect(page.status).toBe(303);
    const target = new URL(page.headers.get("location")!, origin);
    expect(target.pathname).toBe("/zh/authorize");
    expect([...target.searchParams.keys()]).toEqual(["handle"]);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const handle = target.searchParams.get("handle")!;
    const details = await userGrantApi(
      new Request(origin + "/oauth/consent?handle=" + handle, {
        headers: { cookie },
      }),
      env,
      service,
      "consent",
    );
    expect(await details.json()).toMatchObject({
      name: "Client",
      resource,
      allowedScopes: allScopes.split(" "),
      requestedScopes: [basic],
    });
    const approve = await userGrantApi(
      new Request(origin + "/oauth/consent", {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/json" },
        body: JSON.stringify({
          handle,
          decision: "approve",
          selection: {
            access: { mode: "teams", ids: ["a", "b"] },
            scope: basic,
          },
        }),
      }),
      env,
      service,
      "consent",
    );
    expect(approve.status).toBe(200);
    const callback = new URL(
      ((await approve.json()) as { redirect: string }).redirect,
    );
    expect(callback.searchParams.get("state")).toBe("state");
    const token = await oauthEndpoint(
      new Request(origin + "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: "client",
          redirect_uri: params.get("redirect_uri")!,
          code_verifier: verifier,
          resource,
          code: callback.searchParams.get("code")!,
        }),
      }),
      store,
      origin,
    );
    expect(token.status).toBe(200);
    const result = (await token.json()) as { access_token: string };
    const identity = await store.authenticate(result.access_token, resource);
    expect(identity).toMatchObject({ accessMode: "teams", userId: "u" });
    expect(await store.resolver(identity!).resolveSite("a1")).not.toBeNull();
    expect(await store.resolver(identity!).resolveSite("b1")).not.toBeNull();
    expect(await store.resolver(identity!).resolveSite("c1")).toBeNull();
  });
});

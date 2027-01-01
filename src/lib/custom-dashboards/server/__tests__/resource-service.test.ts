// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import {
  createFreshSchemaDatabase,
  createMigratedDatabase,
} from "@/../scripts/schema/database";
import { dispatchApiV1CoreRoute } from "@/lib/api-v1/application/core-dispatcher";
import { TeamDashboardDetailSchema } from "@/lib/api-v1/application/core-registry";
import {
  getCanvasDashboard,
  readCanvasCard,
  updateCanvasDashboard,
} from "@/lib/custom-dashboards/client/api";
import {
  DASHBOARD_LIMITS,
  dashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config";
import {
  dashboardConfigV2Schema,
  migrateDashboardConfigV1,
} from "@/lib/custom-dashboards/contract/config-v2";
import { handleDashboards } from "@/lib/custom-dashboards/server/dashboards";
import {
  dashboardReferences,
  scanVisibleDashboardReferences,
} from "@/lib/custom-dashboards/server/references";
import {
  type DashboardAccess,
  runDashboardResource,
} from "@/lib/custom-dashboards/server/resource-service";
import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type { Env } from "@/lib/edge/types";
import { toolsForUser } from "@/lib/mcp/user-dispatch";
import { GrantAccessResolver } from "@/lib/oauth/grant-access";
import type { UserOAuthIdentity } from "@/lib/oauth/user-store";
import { contentVersion } from "@/lib/resources/mutation/version";

const team = { type: "team", id: "project-team" } as const;
const personal = { type: "personal" } as const;
const scopes = ["analytics:read", "analysis:read", "analysis:write"];
const resource = "https://app.example.test/api/mcp";

function fixture(
  additionalScopes: readonly string[] = [],
  schemaSource: "migrated" | "fresh" = "migrated",
) {
  const grantedScopes = [...scopes, ...additionalScopes];
  const credentialScope = grantedScopes.join(" ");
  const database: DatabaseSync =
    schemaSource === "fresh"
      ? createFreshSchemaDatabase()
      : createMigratedDatabase();
  database.exec(
    "INSERT INTO users(id,email,username) VALUES ('owner','owner@example.test','owner'),('other','other@example.test','other');" +
      "INSERT INTO teams(id,slug,name,owner_user_id) VALUES ('project-team','project-team','Team','owner');" +
      "INSERT INTO team_members(team_id,user_id,role,site_ids_json) VALUES ('project-team','owner','owner','[]'),('project-team','other','member','[\"site-a\"]');" +
      "INSERT INTO sites(id,team_id,name,domain) VALUES ('site-a','project-team','A','a.example.test'),('site-b','project-team','B','b.example.test');" +
      "INSERT OR IGNORE INTO site_identities(site_id) VALUES ('site-a'),('site-b');",
  );
  database
    .prepare(
      "INSERT INTO oauth_clients(id,name,redirects,allowed_scope,registration,expires_at) VALUES ('test-client','Test client','[]',?,'manual',unixepoch()+86400)",
    )
    .run(credentialScope);
  database
    .prepare(
      "INSERT INTO oauth_grants(id,client_id,user_id,resource,redirect_uri,scope,access_mode,authorization_model,expires_at) VALUES ('test-grant','test-client','owner',?,'https://client.example.test/',?,'all','dynamic',unixepoch()+86400)",
    )
    .run(resource, credentialScope);
  const env = {
    DB: createSqliteD1Database(database),
    MAIN_SECRET: "local-sqlite-canvas",
  } as Env;
  const identity: UserOAuthIdentity = {
    kind: "oauth-user",
    grantId: "test-grant",
    userId: "owner",
    resource,
    version: 1,
    scopes: grantedScopes,
    permissionCeiling: grantedScopes,
    protocolScopes: ["analytics:read"],
    accessMode: "all",
    authorizationModel: "dynamic",
  };
  const execute = toolsForUser(
    env,
    identity,
    new GrantAccessResolver(createDatabaseRuntime(env.DB), identity),
    new AbortController().signal,
  );
  const access: DashboardAccess = {
    ...identity,
    allowWholeTeam: true,
    resolveTeam: async (id) =>
      id === team.id ? { scopes, siteIds: ["site-a", "site-b"] } : null,
  };
  return { database, env, execute, access, identity };
}

function legacyMetric(ids = ["views"]) {
  return dashboardConfigSchema.parse({
    defaults: {},
    layout: {
      baseColumns: 6,
      items: ids.map((cardId) => ({ cardId, size: "cube" })),
      overrides: { "2": { order: ids, sizes: { [ids[0]!]: "cube" } } },
    },
    cards: ids.map((id) => ({
      id,
      visualization: { type: "metric", options: { trend: "off" } },
      slots: {
        value: {
          type: { definitionId: "traffic.views", shape: "scalar" },
          bindings: [
            {
              id: id + "-binding",
              source: { type: "site", siteId: "site-a" },
              context: { filterMode: "inherit" },
            },
          ],
        },
      },
    })),
  });
}

function nativeExplore(siteId: string) {
  return dashboardConfigV2Schema.parse({
    version: 2,
    defaults: {},
    layout: { baseColumns: 6, items: [{ cardId: "explore", size: "cube" }] },
    cards: [
      {
        id: "explore",
        queries: [
          {
            id: "visit-query",
            kind: "explore",
            source: { type: "site", siteId },
            context: { filterMode: "inherit" },
            definition: {
              source: "visit",
              measures: [{ id: "count", operation: "metric", metric: "views" }],
            },
          },
        ],
        transforms: [],
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: "visit-query", fieldId: "count" }] },
        },
      },
    ],
  });
}

/** What the withdrawn storage version 3 left behind. */
function withdrawnFormat() {
  const config = nativeExplore("site-a");
  const card = config.cards[0]!;
  return {
    ...config,
    version: 3,
    cards: [
      {
        ...card,
        queries: [
          {
            ...card.queries[0],
            source: { type: "sites", siteIds: ["site-b", "site-a"] },
          },
        ],
      },
    ],
  };
}

function insertRow(
  db: DatabaseSync,
  id: string,
  config: unknown,
  version: number,
  scope: "team" | "private" = "team",
) {
  db.prepare(
    "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,'owner','project-team',?,?,?,?,1)",
  ).run(id, scope, id, JSON.stringify(config), version);
}

function snapshot(db: DatabaseSync, id: string) {
  return db
    .prepare(
      "SELECT name,config_json,config_version,revision FROM dashboards WHERE id=?",
    )
    .get(id);
}

function renderFixtureFacts(db: DatabaseSync, now: number) {
  const visit = db.prepare(
    "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?1,?1,?1,'/check',?2,?2,'complete','demo.test' FROM site_identities WHERE site_id=?3",
  );
  visit.run("first", now - 1000, "site-a");
  visit.run("second", now - 900, "site-a");
  visit.run("excluded-cross-site", now - 1000, "site-b");
}

describe("dashboard resources with actual SQLite providers and OAuth grant", () => {
  it.each([
    { type: "team", teamId: team.id },
    { type: "sites", siteIds: ["site-a", "site-b"] },
  ])(
    "reads a scoped Explore card in a saved dashboard and a batched draft (%j)",
    async (source) => {
      const { database, execute } = fixture();
      const now = Date.now();
      try {
        renderFixtureFacts(database, now);
        const config = nativeExplore("site-a");
        const saved = {
          ...config,
          cards: config.cards.map((card) => ({
            ...card,
            queries: card.queries.map((query) => ({ ...query, source })),
          })),
        };
        const id = "scoped-board";
        insertRow(database, id, saved, 2);
        const args = { type: "dashboard", subject: team, id };
        const timeRange = {
          kind: "absolute",
          from: new Date(now - 10_000).toISOString(),
          to: new Date(now).toISOString(),
          timeZone: "UTC",
        };
        const expected = {
          cardId: "explore",
          status: "ok",
          datasets: [
            expect.objectContaining({
              rows: [
                expect.objectContaining({
                  values: { count: { kind: "value", value: 3 } },
                }),
              ],
            }),
          ],
        };
        await expect(
          execute("get_resource", {
            ...args,
            view: "data",
            cardIds: ["explore"],
            timeRange,
          }),
        ).resolves.toMatchObject({ data: { cards: [expected] }, version: "1" });
        await expect(
          execute("save_resource", {
            ...args,
            action: "update",
            expectedVersion: "1",
            dryRun: true,
            data: {
              name: "Draft",
              previewCards: { cardIds: ["explore"], timeRange },
            },
          }),
        ).resolves.toMatchObject({
          executed: false,
          preview: { cardResults: [expected] },
          version: "1",
        });
        expect(snapshot(database, id)).toMatchObject({ name: id, revision: 1 });

        insertRow(
          database,
          "restricted-filter-board",
          {
            ...saved,
            defaults: {
              ...saved.defaults,
              filterDsl: 'page.query eq "token=x"',
            },
          },
          2,
        );
        await expect(
          execute("get_resource", {
            ...args,
            id: "restricted-filter-board",
            view: "data",
            cardIds: ["explore"],
            timeRange,
          }),
        ).resolves.toMatchObject({
          data: { cards: [{ datasets: [], queries: [{ status: "error" }] }] },
        });
      } finally {
        database.close();
      }
    },
  );

  it("copies whole dashboards with remapped sites and inserts copies of individual cards", async () => {
    const { database, execute } = fixture();
    try {
      insertRow(database, "source-board", nativeExplore("site-a"), 2);
      const copy = {
        subject: team,
        id: "source-board",
        expectedVersion: "1",
        sources: { "site:site-a": "site-b" },
      };
      await expect(
        execute("save_resource", {
          type: "dashboard",
          subject: personal,
          action: "create",
          dryRun: true,
          data: { name: "Copy", copy },
        }),
      ).resolves.toMatchObject({ executed: false, preview: { cardCount: 1 } });
      const request = {
        type: "dashboard",
        subject: personal,
        action: "create",
        dryRun: false,
        idempotencyKey: "copy-dashboard-fixture",
        data: { name: "Copy", copy },
      };
      const created = (await execute("save_resource", request)) as {
        data: { id: string };
        version: string;
      };
      await expect(execute("save_resource", request)).resolves.toEqual(created);
      await expect(
        execute("get_resource", {
          type: "dashboard",
          subject: personal,
          id: created.data.id,
          cardId: "explore",
        }),
      ).resolves.toMatchObject({
        data: {
          card: { queries: [{ source: { type: "site", siteId: "site-b" } }] },
        },
      });
      await expect(
        execute("save_resource", {
          type: "dashboard",
          subject: personal,
          id: created.data.id,
          action: "update",
          expectedVersion: created.version,
          dryRun: false,
          data: {
            copyCard: {
              ...copy,
              cardId: "explore",
              asCardId: "second-explore",
            },
          },
        }),
      ).resolves.toMatchObject({
        data: { cards: [{ id: "explore" }, { id: "second-explore" }] },
        version: "2",
      });
      expect(snapshot(database, "source-board")).toMatchObject({ revision: 1 });
    } finally {
      database.close();
    }
  });

  it("replays a Dashboard copy after its source changes or disappears while checking target access", async () => {
    const { database, execute } = fixture();
    try {
      insertRow(database, "source-board", nativeExplore("site-a"), 2);
      const copy = {
        subject: team,
        id: "source-board",
        expectedVersion: "1",
        sources: { "site:site-a": "site-b" },
      };
      const request = {
        type: "dashboard",
        subject: personal,
        action: "create",
        dryRun: false,
        idempotencyKey: "retry-dashboard-copy",
        data: { name: " Copy ", copy },
      };
      const created = await execute("save_resource", request);
      const oldPayloadHash = await contentVersion({
        teamId: null,
        name: "Copy",
        description: "",
        icon: "",
        visibility: "private",
        config: null,
        copy,
      });
      expect(
        database
          .prepare("SELECT payload_hash FROM mcp_resource_create_receipts")
          .get(),
      ).toEqual({ payload_hash: oldPayloadHash });

      database.exec("UPDATE dashboards SET revision=2 WHERE id='source-board'");
      await expect(execute("save_resource", request)).resolves.toEqual(created);
      await expect(
        execute("save_resource", {
          ...request,
          idempotencyKey: "fresh-dashboard-copy",
        }),
      ).rejects.toThrow("conflict");

      database.exec("DELETE FROM dashboards WHERE id='source-board'");
      await expect(execute("save_resource", request)).resolves.toEqual(created);
      await expect(
        execute("save_resource", {
          ...request,
          idempotencyKey: "fresh-dashboard-copy",
        }),
      ).rejects.toThrow("unavailable");
      await expect(
        execute("save_resource", {
          ...request,
          data: { ...request.data, name: "Different copy" },
        }),
      ).rejects.toThrow("conflict");

      database
        .prepare(
          "UPDATE team_members SET site_ids_json=? WHERE user_id='owner'",
        )
        .run(JSON.stringify(["site-a"]));
      await expect(execute("save_resource", request)).rejects.toThrow("denied");
    } finally {
      database.close();
    }
  });

  it("keeps normal dashboard access available when the management lookup fails", async () => {
    const { database, access, env } = fixture();
    try {
      insertRow(database, "owned-board", nativeExplore("site-a"), 2);
      insertRow(database, "shared-board", nativeExplore("site-a"), 2);
      database.exec(
        "UPDATE dashboards SET owner_user_id='other' WHERE id='shared-board'",
      );
      const canManageTeam = vi.fn(async () => {
        throw Error("management lookup failed");
      });
      const unreliable = { ...access, canManageTeam };
      const owned = { subject: team, id: "owned-board", view: "definition" };
      await expect(
        runDashboardResource(env, unreliable, "get_resource", owned),
      ).resolves.toMatchObject({ data: { canDelete: true } });
      await expect(
        runDashboardResource(env, unreliable, "delete_resource", owned),
      ).resolves.toMatchObject({ preview: true });
      expect(canManageTeam).not.toHaveBeenCalled();

      const shared = { subject: team, id: "shared-board", view: "definition" };
      await expect(
        runDashboardResource(env, unreliable, "get_resource", shared),
      ).resolves.toMatchObject({ data: { canDelete: false } });
      await expect(
        runDashboardResource(env, unreliable, "delete_resource", {
          ...shared,
          confirmId: shared.id,
          expectedVersion: "1",
        }),
      ).rejects.toThrow("management lookup failed");
      expect(snapshot(database, shared.id)).toMatchObject({ revision: 1 });
    } finally {
      database.close();
    }
  });

  it("requires whole-team management to delete a colleague's shared dashboard", async () => {
    const { database, execute, access, env } = fixture();
    try {
      database
        .prepare(
          "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES('other-dashboard','other',?,'team','Other',?,2,1)",
        )
        .run(team.id, JSON.stringify(nativeExplore("site-a")));
      const id = "other-dashboard";
      const args = { subject: team, id, view: "definition" };
      const restricted = {
        ...access,
        canManageTeam: async () => false,
        allowWholeTeam: false,
      };
      await expect(
        runDashboardResource(env, restricted, "get_resource", args),
      ).resolves.toMatchObject({ data: { canDelete: false } });
      await expect(
        runDashboardResource(env, restricted, "delete_resource", args),
      ).rejects.toThrow("denied");
      await expect(
        runDashboardResource(env, restricted, "delete_resource", {
          ...args,
          confirmId: id,
          expectedVersion: "1",
        }),
      ).rejects.toThrow("denied");
      await expect(
        execute("delete_resource", { type: "dashboard", subject: team, id }),
      ).resolves.toMatchObject({ preview: true, version: "1" });
      await expect(
        execute("delete_resource", {
          type: "dashboard",
          subject: team,
          id,
          confirmId: id,
          expectedVersion: "1",
        }),
      ).resolves.toEqual({ deleted: true, id });
    } finally {
      database.close();
    }
  });

  it("reads authorized insight history and delivery status without exposing rule data", async () => {
    const { database, execute } = fixture();
    try {
      database
        .prepare(
          "INSERT INTO site_insights(id,site_id,family,direction,status,start_day,last_day,time_zone,data_json,created_at,updated_at) VALUES ('insight','site-a','traffic','up','open',1,2,'UTC','{}',0,0)",
        )
        .run();
      database
        .prepare(
          "INSERT INTO notification_rules(id,team_id,site_id,name,type,recipient_json,last_checked_at) VALUES ('rule',?,'site-a','Anomalies','insight','{\"address\":\"test@example.test\"}',10)",
        )
        .run(team.id);
      database
        .prepare(
          "INSERT INTO notification_messages(id,team_id,site_id,user_id,rule_id,type,title,delivery_status,created_at) VALUES ('message',?,'site-a','owner','rule','insight','Anomaly','sent',unixepoch()-60)",
        )
        .run(team.id);
      const subject = { type: "site", id: "site-a" };
      await expect(
        execute("discover", {
          type: "resource",
          resourceType: "insight",
          subject,
        }),
      ).resolves.toMatchObject({
        items: [{ id: "insight", family: "traffic" }],
      });
      await expect(
        execute("get_resource", { type: "insight", subject, id: "insight" }),
      ).resolves.toMatchObject({
        data: { id: "insight", timeZone: "UTC", changes: [] },
      });
      await expect(
        execute("get_resource", {
          type: "insight",
          subject: { ...subject, id: "site-b" },
          id: "insight",
        }),
      ).rejects.toThrow("unavailable");
      await expect(
        execute("discover", {
          type: "resource",
          resourceType: "notification_rule",
          subject: team,
        }),
      ).resolves.toMatchObject({ items: [{ id: "rule", lastCheckedAt: 10 }] });
      const detail = await execute("get_resource", {
        type: "notification_rule",
        subject: team,
        id: "rule",
      });
      expect(detail).toMatchObject({
        data: { delivery: { statuses: [{ status: "sent", count: 1 }] } },
      });
      expect(JSON.stringify(detail)).not.toContain("test@example.test");
    } finally {
      database.close();
    }
  });

  it("paginates team insights by local date, preserves coverage and follows live site restrictions", async () => {
    const { database, env, identity, execute } = fixture();
    try {
      const insert = database.prepare(
        "INSERT INTO site_insights(id,site_id,family,direction,status,important,start_day,last_day,time_zone,data_json,created_at,updated_at) VALUES (?,?,'traffic','up',?,1,?,?,'UTC','{}',0,0)",
      );
      insert.run("new-a", "site-a", "open", 3, 6);
      insert.run("recent-b", "site-b", "open", 1, 5);
      insert.run("old-a", "site-a", "open", 1, 2);
      insert.run("recovered-a", "site-a", "recovered", 3, 6);
      database
        .prepare(
          "INSERT INTO site_insight_settings(site_id, enabled, time_zone, run_slot, last_day, updated_at) VALUES ('site-a',1,'Asia/Shanghai',0,7,0)",
        )
        .run();
      const args = {
        type: "resource",
        resourceType: "insight",
        subject: team,
        limit: 1,
        insightFilters: {
          from: "1970-01-06",
          to: "1970-01-08",
          category: "traffic",
          status: "open",
          importantOnly: true,
        },
      };
      const first = (await execute("discover", args)) as { cursor: string };
      expect(first).toMatchObject({
        items: [{ id: "new-a", siteId: "site-a" }],
        sites: [
          {
            siteId: "site-a",
            analyzedThrough: "1970-01-08",
            timeZone: "Asia/Shanghai",
          },
          { siteId: "site-b", analyzedThrough: null },
        ],
        coverage: { siteCount: 2, analyzedSiteCount: 1, truncated: false },
        hasMore: true,
        cursor: expect.any(String),
      });
      await expect(
        execute("discover", { ...args, cursor: first.cursor }),
      ).resolves.toMatchObject({
        items: [{ id: "recent-b", siteId: "site-b" }],
        cursor: null,
      });
      await expect(
        execute("discover", {
          ...args,
          cursor: first.cursor,
          insightFilters: { ...args.insightFilters, category: "goal" },
        }),
      ).rejects.toThrow("invalid-cursor");

      database
        .prepare(
          "UPDATE oauth_grants SET access_mode='sites' WHERE id='test-grant'",
        )
        .run();
      database
        .prepare(
          "INSERT INTO oauth_grant_sites(grant_id,site_id,team_id) VALUES ('test-grant','site-a',?)",
        )
        .run(team.id);
      const restricted = { ...identity, accessMode: "sites" as const };
      const executeRestricted = toolsForUser(
        env,
        restricted,
        new GrantAccessResolver(createDatabaseRuntime(env.DB), restricted),
        new AbortController().signal,
      );
      const second = await executeRestricted("discover", args);
      expect(second).toMatchObject({
        items: [{ id: "new-a", siteId: "site-a" }],
        sites: [{ siteId: "site-a" }],
        coverage: { siteCount: 1 },
        cursor: null,
      });
      expect(JSON.stringify(second)).not.toContain("site-b");
      await expect(
        executeRestricted("discover", { ...args, cursor: first.cursor }),
      ).rejects.toThrow("invalid-cursor");
      await expect(
        executeRestricted("discover", {
          ...args,
          insightFilters: { ...args.insightFilters, siteIds: ["site-b"] },
        }),
      ).rejects.toThrow("denied");
    } finally {
      database.close();
    }
  });

  it("reports system selectors on ordinary-only views while keeping real custom names available", async () => {
    const { database, execute } = fixture([
      "event_schema:read",
      "analytics_detail:read",
    ]);
    try {
      const subject = { type: "site", id: "site-a" };
      for (const [view, extra] of [
        ["detail", {}],
        ["fields", {}],
        ["field_values", { fieldPath: "/url", fieldValueType: "string" }],
      ] as const) {
        for (const eventName of ["system:#outbound_click", "#outbound_click"]) {
          await expect(
            execute("query", {
              type: "events",
              view,
              subject,
              mode: "validate",
              params: { eventName, ...extra },
            }),
          ).rejects.toMatchObject({
            issues: [
              {
                path: ["params", "eventName"],
                reason: "unsupported_event_identity",
                suggestion: expect.stringContaining("eventTargets"),
              },
            ],
            help: { topic: "query", item: "explore" },
          });
        }
      }
      database
        .prepare(
          "INSERT INTO event_names(site_pk,name) SELECT site_pk,'#outbound_click' FROM site_identities WHERE site_id='site-a'",
        )
        .run();
      await expect(
        execute("query", {
          type: "events",
          view: "detail",
          subject,
          mode: "validate",
          params: { eventName: "#outbound_click" },
        }),
      ).resolves.toMatchObject({ executed: false });
      await expect(
        execute("query", {
          type: "events",
          view: "detail",
          subject,
          mode: "validate",
          params: { eventName: "system:#outbound_click" },
        }),
      ).rejects.toMatchObject({
        issues: [{ reason: "unsupported_event_identity" }],
      });
      await expect(
        execute("query", {
          type: "traffic",
          view: "breakdown",
          subject,
          mode: "validate",
          params: { dimension: "traffic.channel" },
        }),
      ).rejects.toMatchObject({
        help: { topic: "query", item: "traffic.channels" },
      });
      await expect(
        execute("get_resource", {
          type: "tracking_settings",
          subject,
          id: subject.id,
          includeConfig: true,
        }),
      ).rejects.toMatchObject({
        issues: [{ path: ["includeConfig"], reason: "unsupported_parameter" }],
      });
    } finally {
      database.close();
    }
  });

  it("queries traffic patterns using the reporting clock and the site's facts", async () => {
    const { database, execute } = fixture();
    const now = Date.now();
    try {
      renderFixtureFacts(database, now);
      const result = (await execute("query", {
        type: "traffic",
        view: "patterns",
        mode: "execute",
        params: { basis: "report" },
        subject: { type: "site", id: "site-a" },
        timeRange: {
          kind: "absolute",
          from: new Date(now - 10_000).toISOString(),
          to: new Date(now).toISOString(),
          timeZone: "UTC",
        },
      })) as { data: { cells: [number, number, number][] } };
      expect(result.data.cells.reduce((views, row) => views + row[1], 0)).toBe(
        2,
      );
    } finally {
      database.close();
    }
  });

  it("saves an append of two branches from one authorized report and matches SQLite UNION ALL on hard reload", async () => {
    const { database, env } = fixture();
    const id = "00000000-0000-4000-8000-000000000816";
    const end = Date.now(),
      start = end - 10000;
    const timeRange = {
      kind: "absolute" as const,
      from: new Date(start).toISOString(),
      to: new Date(end).toISOString(),
      timeZone: "UTC",
    };
    let actor = "owner";
    const transport = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((url, init) =>
        handleDashboards(
          new Request(new URL(String(url), "https://app.example.test"), init),
          env,
          {
            session: {
              userId: actor,
              username: actor,
              displayName: actor,
              systemRole: "user",
              exp: 9_999_999_999,
            },
            dashboardId: id,
          },
        ),
      );
    try {
      const put = database.prepare(
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname,country) SELECT site_pk,site_id,?1,?1,?1,'/',?2,?2,'complete','fixture.test',?3 FROM site_identities WHERE site_id=?4",
      );
      for (const [i, country] of ["CA", "DE", "DE", "US"].entries())
        put.run("union-" + i, end - 1000, country, "site-a");
      put.run("outside-window", start - 1, "DE", "site-a");
      put.run("outside-site", end - 1000, "DE", "site-b");
      const initial = nativeExplore("site-a");
      insertRow(database, id, initial, 2, "private");
      const card = initial.cards[0]!;
      const source = card.queries[0]!;
      if (source.kind !== "explore") throw new Error("Expected native Explore");
      const filterBranch = (id: string, excluded: string) => ({
        id,
        kind: "filter",
        inputs: [source.id],
        params: {
          mode: "all",
          predicates: [{ fieldId: "country", operator: "ne", value: excluded }],
        },
      });
      const ordered = (id: string, input: string) => ({
        id,
        kind: "sort",
        inputs: [input],
        params: {
          order: [{ fieldId: "country", direction: "asc", absent: "last" }],
        },
      });
      const draft = dashboardConfigV2Schema.parse({
        ...initial,
        cards: [
          {
            ...card,
            queries: [
              {
                ...source,
                definition: {
                  ...source.definition,
                  dimensions: [
                    {
                      id: "country",
                      field: { kind: "visit", field: "country" },
                    },
                  ],
                },
              },
            ],
            transforms: [
              filterBranch("left-filter", "US"),
              ordered("left", "left-filter"),
              filterBranch("right-filter", "CA"),
              ordered("right", "right-filter"),
              {
                kind: "union",
                id: "stack",
                inputs: ["left", "right"],
                params: { mode: "append" },
              },
            ],
            visualization: {
              mode: "preset",
              presetId: "table",
              presetVersion: 1,
              bindings: {
                dimensions: [{ datasetId: "stack", fieldId: "country" }],
                measures: [{ datasetId: "stack", fieldId: "count" }],
              },
            },
          },
        ],
      });
      const sql = database.prepare(`WITH counts AS (
        SELECT country,COUNT(*) AS n FROM visits WHERE site_id='site-a' AND started_at>=? AND started_at<? GROUP BY country
      ) SELECT 0 AS side,country,n FROM counts WHERE country<>'US'
        UNION ALL SELECT 1 AS side,country,n FROM counts WHERE country<>'CA' ORDER BY side,country`);
      const assertAppend = (
        data: Awaited<ReturnType<typeof readCanvasCard>>,
      ) => {
        const expected = sql.all(start, end);
        expect(data.status).toBe("ok");
        expect(data.transformIssues).toEqual([]);
        const stack = data.datasets.find((t) => t.id === "stack");
        if (stack?.kind !== "table")
          throw new Error("Expected persisted append table");
        const value = (v: unknown) => ({ kind: "value", value: v });
        expect(
          stack.rows.map((r) => ({
            side: r.key[0],
            country: r.values.country,
            n: r.values.count,
          })),
        ).toEqual(
          expected.map((r) => ({
            side: value(r.side),
            country: value(r.country),
            n: value(r.n),
          })),
        );
        expect(stack.columns.find((c) => c.id === "count")?.additivity).toBe(
          "non-additive",
        );
        expect(stack.totals).toBeUndefined();
        expect(stack.metadata.totalBasis).toBeUndefined();
        expect(stack.metadata.additivePartitionFields).toBeUndefined();
      };
      const before = snapshot(database, id);
      expect(sql.all(start, end).map((r) => [r.side, r.country, r.n])).toEqual([
        [0, "CA", 1],
        [0, "DE", 2],
        [1, "DE", 2],
        [1, "US", 1],
      ]);
      assertAppend(
        await readCanvasCard(id, card.id, { timeRange }, undefined, draft),
      );
      expect(snapshot(database, id)).toEqual(before);
      const save = await updateCanvasDashboard(id, {
        expectedRevision: 1,
        config: draft,
      });
      expect(save.dashboard.revision).toBe(2);
      const reloaded = await getCanvasDashboard(id);
      expect(reloaded.dashboard.config.cards[0]!.transforms).toEqual(
        draft.cards[0]!.transforms,
      );
      put.run("late-de", end - 500, "DE", "site-a");
      expect(sql.all(start, end).map((r) => r.n)).toEqual([1, 3, 3, 1]);
      assertAppend(await readCanvasCard(id, card.id, { timeRange }));
      const url = new URL(
        "https://app.example.test/api/private/dashboards/" + id,
      );
      url.searchParams.set("configVersion", "2");
      url.searchParams.set("view", "data-batch");
      url.searchParams.set("cardId", card.id);
      url.searchParams.set("timeRange", JSON.stringify(timeRange));
      const batch = await fetch(url);
      expect(batch.status).toBe(200);
      const body = (await batch.json()) as {
        cards: {
          cardId: string;
          data: Awaited<ReturnType<typeof readCanvasCard>>;
        }[];
      };
      expect(body.cards.map((item) => item.cardId)).toEqual([card.id]);
      assertAppend(body.cards[0]!.data);
      actor = "other";
      await expect(
        readCanvasCard(id, card.id, { timeRange }),
      ).rejects.toMatchObject({ status: 404 });
      expect((await fetch(url)).status).toBe(404);
    } finally {
      transport.mockRestore();
      database.close();
    }
  });

  it("previews, CAS-saves and reloads an exact cast in a portable private card through the normal client and OAuth tool", async () => {
    const { database, env, execute } = fixture();
    const id = "00000000-0000-4000-8000-000000000715";
    const now = Date.now();
    const timeRange = {
      kind: "absolute" as const,
      from: new Date(now - 10000).toISOString(),
      to: new Date(now).toISOString(),
      timeZone: "UTC",
    };
    let actor = "owner";
    const transport = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((url, init) =>
        handleDashboards(
          new Request(new URL(String(url), "https://app.example.test"), init),
          env,
          {
            session: {
              userId: actor,
              username: actor,
              displayName: actor,
              systemRole: "user",
              exp: 9_999_999_999,
            },
            dashboardId: id,
          },
        ),
      );
    try {
      renderFixtureFacts(database, now);
      const source = nativeExplore("site-a");
      insertRow(database, id, source, 2, "private");
      const initial = snapshot(database, id);
      const card = source.cards[0]!;
      const transforms = [
        {
          kind: "cast",
          id: "labels",
          inputs: ["visit-query"],
          params: {
            fieldId: "count",
            as: "countLabel",
            mode: "integer-to-text",
          },
        },
        {
          kind: "cast",
          id: "numeric",
          inputs: ["labels"],
          params: {
            fieldId: "countLabel",
            as: "countAgain",
            mode: "text-to-integer",
          },
        },
      ];
      const bindings = {
        value: [{ datasetId: "numeric", fieldId: "countAgain" }],
      };
      const draft = dashboardConfigV2Schema.parse({
        ...source,
        cards: [
          {
            ...card,
            transforms,
            visualization: { ...card.visualization, bindings },
          },
        ],
      });
      const sqlOracle = database.prepare(
        "SELECT count(*) AS n, printf('%d', count(*)) AS label FROM visits WHERE site_id = 'site-a' AND started_at >= ? AND started_at < ?",
      );
      const expected = () => {
        const oracle = sqlOracle.get(now - 10000, now)!;
        return {
          status: "ok",
          datasets: expect.arrayContaining([
            expect.objectContaining({
              id: "labels",
              columns: expect.arrayContaining([
                expect.objectContaining({
                  id: "countLabel",
                  type: "string",
                  role: "measure",
                }),
              ]),
              rows: [
                expect.objectContaining({
                  values: expect.objectContaining({
                    countLabel: { kind: "value", value: oracle.label },
                  }),
                }),
              ],
            }),
            expect.objectContaining({
              id: "numeric",
              columns: expect.arrayContaining([
                expect.objectContaining({
                  id: "countAgain",
                  type: "integer",
                  role: "measure",
                  aggregation: null,
                  additivity: "non-additive",
                }),
              ]),
              rows: [
                expect.objectContaining({
                  values: expect.objectContaining({
                    countAgain: { kind: "value", value: oracle.n },
                  }),
                }),
              ],
            }),
          ]),
        };
      };
      expect(sqlOracle.get(now - 10000, now)).toEqual({ n: 2, label: "2" });
      const preview = await readCanvasCard(
        id,
        card.id,
        { timeRange },
        undefined,
        draft,
      );
      expect(transport.mock.calls.at(-1)?.[1]?.method).toBe("POST");
      expect(preview).toMatchObject(expected());
      expect(snapshot(database, id)).toEqual(initial);
      const saved = await updateCanvasDashboard(id, {
        expectedRevision: 1,
        config: draft,
      });
      expect(saved.dashboard).toMatchObject({
        revision: 2,
        storedConfigVersion: 2,
      });
      await expect(
        updateCanvasDashboard(id, { expectedRevision: 1, config: source }),
      ).rejects.toMatchObject({ status: 409, currentRevision: 2 });
      const persisted = snapshot(database, id);
      expect(persisted).toMatchObject({ config_version: 2, revision: 2 });
      expect(JSON.parse(String(persisted!.config_json))).toMatchObject({
        cards: [{ transforms, visualization: { bindings } }],
      });
      const reloaded = await getCanvasDashboard(id);
      expect(reloaded.dashboard.config).toMatchObject({
        cards: [{ transforms, visualization: { bindings } }],
      });

      // New fact after Save: subsequent reads must execute the saved graph, not echo draft cells.
      database
        .prepare(
          "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,'late','late','late','/check',?1,?1,'complete','demo.test' FROM site_identities WHERE site_id='site-a'",
        )
        .run(now - 500);
      expect(sqlOracle.get(now - 10000, now)).toEqual({ n: 3, label: "3" });
      const selection = { timeRange };
      const single = await readCanvasCard(id, card.id, selection);
      expect(single).toMatchObject(expected());
      const batchUrl = new URL(
        "https://app.example.test/api/private/dashboards/" + id,
      );
      batchUrl.searchParams.set("configVersion", "2");
      batchUrl.searchParams.set("view", "data-batch");
      batchUrl.searchParams.set("cardId", card.id);
      batchUrl.searchParams.set("timeRange", JSON.stringify(timeRange));
      const batch = await fetch(batchUrl);
      expect(batch.status).toBe(200);
      expect(await batch.json()).toMatchObject({
        cards: [{ cardId: card.id, data: expected() }],
      });

      const read = {
        subject: team,
        type: "dashboard",
        id,
        cardId: card.id,
        configVersion: 2,
        view: "data",
        timeRange,
      } as const;
      await expect(execute("get_resource", read)).resolves.toMatchObject({
        version: "2",
        data: { ...expected(), datasetEncoding: "typed-dataset-refs-v1" },
      });
      actor = "other";
      await expect(
        readCanvasCard(id, card.id, selection),
      ).rejects.toMatchObject({ status: 404 });
      expect((await fetch(batchUrl)).status).toBe(404);
      database
        .prepare(
          "UPDATE team_members SET site_ids_json=? WHERE user_id='owner'",
        )
        .run('["site-b"]');
      await expect(execute("get_resource", read)).rejects.toThrow(
        "unavailable",
      );
      expect(snapshot(database, id)).toEqual(persisted);
    } finally {
      transport.mockRestore();
      database.close();
    }
  });

  it("normalizes old Card Data without writing, creates one V2 receipt on replay, and reads exact scoped P2 facts", async () => {
    const { database, env, execute } = fixture();
    try {
      const now = Date.now();
      renderFixtureFacts(database, now);
      const timeRange = {
        kind: "absolute",
        from: new Date(now - 10000).toISOString(),
        to: new Date(now).toISOString(),
        timeZone: "UTC",
      };
      const legacy = legacyMetric();
      insertRow(database, "legacy", legacy, 1);
      const baseline = snapshot(database, "legacy");
      const base = {
        subject: team,
        type: "dashboard",
        view: "data",
        timeRange,
      } as const;

      const cardRead = {
        ...base,
        view: "both",
        id: "legacy",
        cardId: "views",
      } as const;
      const legacyRead = await execute("get_resource", cardRead);
      const normalized = await execute("get_resource", {
        ...cardRead,
        configVersion: 2,
      });
      expect(normalized).toMatchObject({
        version: "1",
        definition: { data: { configVersion: 2, storedConfigVersion: 1 } },
        data: {
          cardId: "views",
          status: "ok",
          queriesExecuted: 1,
          datasetEncoding: "typed-dataset-refs-v1",
          queries: [{ queryId: "views-binding", datasetId: "views-binding" }],
          datasets: [
            {
              id: "views-binding",
              totals: { value: { kind: "value", value: 2 } },
            },
          ],
        },
      });
      expect(legacyRead).toEqual(normalized);
      expect(normalized).not.toHaveProperty("data.bindings");
      expect(snapshot(database, "legacy")).toEqual(baseline);
      await expect(
        execute("get_resource", { ...base, id: "legacy" }),
      ).rejects.toThrow("invalid_input");
      await expect(
        execute("get_resource", {
          ...base,
          id: "legacy",
          cardId: "unknown",
        }),
      ).rejects.toThrow("unavailable");

      const create = {
        subject: team,
        type: "dashboard",
        action: "create",
        idempotencyKey: "sqlite-canvas-explore",
        dryRun: false,
        data: {
          name: "Explore facts",
          visibility: "team",
          config: nativeExplore("site-a"),
        },
      } as const;
      const result = await execute("save_resource", create);
      expect(result).toMatchObject({
        version: "1",
        data: { configVersion: 2 },
      });
      const id = (result as { data: { id: string } }).data.id;
      await expect(execute("save_resource", create)).resolves.toEqual(result);
      await expect(
        execute("save_resource", {
          ...create,
          data: { ...create.data, name: "Conflicting replay" },
        }),
      ).rejects.toThrow("conflict");
      expect(
        database
          .prepare(
            "SELECT resource_id,kind,status FROM mcp_resource_create_receipts",
          )
          .all(),
      ).toEqual([{ resource_id: id, kind: "dashboard", status: "ready" }]);
      const read = { ...base, id, cardId: "explore" };
      await expect(execute("get_resource", read)).resolves.toMatchObject({
        version: "1",
        data: {
          queriesExecuted: 1,
          datasets: [{ totals: { count: { kind: "value", value: 2 } } }],
        },
      });

      database
        .prepare(
          "UPDATE team_members SET site_ids_json=? WHERE user_id='owner'",
        )
        .run('["site-b"]');
      await expect(execute("get_resource", read)).rejects.toThrow(
        "unavailable",
      );
      expect(snapshot(database, id)).toMatchObject({
        config_version: 2,
        revision: 1,
        name: "Explore facts",
      });
    } finally {
      database.close();
    }
  });

  it("serves V2 for legacy REST resources with either selector without writing", async () => {
    const { database, env } = fixture();
    try {
      const id = "historical";
      const legacy = legacyMetric();
      insertRow(database, id, legacy, 1);
      const before = snapshot(database, id);
      const principal: ApiKeyPrincipal = {
        keyId: "synthetic-key",
        teamId: "project-team",
        prefix: "fixture",
        scopes: ["analysis:read"],
        siteIds: ["site-a"],
      };
      const get = (search = "", auth = principal, target = id) =>
        dispatchApiV1CoreRoute({
          routeId: "core.team.dashboards.get",
          dashboardId: target,
          request: new Request(
            "https://app.example.test/api/v1/team/dashboards/" +
              target +
              search,
          ),
          env,
          principal: auth,
        });
      const check = async (search: string, expected: object) => {
        const response = await get(search);
        expect(response.status).toBe(200);
        const envelope: unknown = await response.json();
        if (!envelope || typeof envelope !== "object" || !("data" in envelope))
          throw new Error("Expected dashboard detail envelope");
        const raw = envelope.data;
        expect(TeamDashboardDetailSchema.parse(raw)).toEqual(raw);
        expect(raw).toMatchObject(expected);
        return raw;
      };
      const summary = await check("", {
        id,
        configVersion: 2,
        storedConfigVersion: 1,
        revision: 1,
        cards: [{ id: "views", visualization: "metric" }],
        canEdit: false,
        canDelete: false,
      });
      expect(summary).not.toHaveProperty("config");
      expect(summary).not.toHaveProperty("card");
      const full = await check("?includeConfig=true", {
        id,
        configVersion: 2,
        storedConfigVersion: 1,
        config: migrateDashboardConfigV1(legacy),
      });
      expect(full).toHaveProperty("storedConfigVersion", 1);
      await check("?cardId=views", {
        configVersion: 2,
        storedConfigVersion: 1,
        card: migrateDashboardConfigV1(legacy).cards[0],
      });
      await check("?includeConfig=true&configVersion=2", {
        configVersion: 2,
        storedConfigVersion: 1,
        config: migrateDashboardConfigV1(legacy),
      });
      expect((await get("?configVersion=1")).status).toBe(400);
      const restricted = { ...principal, siteIds: ["site-b"] };
      for (const selector of ["", "&configVersion=2"]) {
        const response = await get(
          "?includeConfig=true" + selector,
          restricted,
        );
        expect(response.status).toBe(404);
        const payload: unknown = await response.json();
        expect(payload).toMatchObject({
          error: { code: "resource_not_found" },
        });
        expect(payload).not.toHaveProperty("data");
        expect(JSON.stringify(payload)).not.toContain("site-a");
      }
      expect(snapshot(database, id)).toEqual(before);
    } finally {
      database.close();
    }
  });

  it("does not publish a stored format it cannot read through REST", async () => {
    const { database, env } = fixture();
    try {
      const id = "private-format.3";
      insertRow(database, id, withdrawnFormat(), 3);
      const before = snapshot(database, id);
      const principal: ApiKeyPrincipal = {
        keyId: "synthetic-key",
        teamId: "project-team",
        prefix: "fixture",
        scopes: ["analysis:read"],
        siteIds: [],
      };
      const get = (search = "", auth = principal, target = id) =>
        dispatchApiV1CoreRoute({
          routeId: "core.team.dashboards.get",
          dashboardId: target,
          request: new Request(
            "https://app.example.test/api/v1/team/dashboards/" +
              target +
              search,
          ),
          env,
          principal: auth,
        });
      for (const search of [
        "",
        "?includeConfig=true",
        "?cardId=explore",
        "?configVersion=2",
      ]) {
        const response = await get(search);
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain("site-b");
      }
      const restricted = { ...principal, siteIds: ["site-a"] };
      const list = (auth: ApiKeyPrincipal) =>
        dispatchApiV1CoreRoute({
          routeId: "core.team.dashboards.list",
          request: new Request(
            "https://app.example.test/api/v1/team/dashboards",
          ),
          env,
          principal: auth,
        });
      const published = await list(principal);
      expect(published.status).toBe(200);
      expect(await published.json()).toMatchObject({
        data: { items: [] },
      });
      const invisible = await list(restricted);
      expect(invisible.status).toBe(200);
      expect(await invisible.json()).toMatchObject({ data: { items: [] } });
      const denied = await get("?includeConfig=true", restricted);
      const missing = await get("?includeConfig=true", restricted, "missing");
      expect(denied.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(((await denied.json()) as { error: unknown }).error).toEqual(
        ((await missing.json()) as { error: unknown }).error,
      );
      expect(snapshot(database, id)).toEqual(before);
    } finally {
      database.close();
    }
  });

  it("refuses to read, write or delete a stored format it cannot read through MCP", async () => {
    const { database, execute } = fixture();
    try {
      const id = "private-format.3";
      insertRow(database, id, withdrawnFormat(), 3);
      const before = snapshot(database, id);
      const base = { subject: team, type: "dashboard", id } as const;
      for (const extra of [{}, { includeConfig: true }, { configVersion: 2 }])
        await expect(
          execute("get_resource", { ...base, view: "definition", ...extra }),
        ).rejects.toThrow("unavailable");
      await expect(
        execute("get_resource", {
          ...base,
          view: "data",
          cardId: "explore",
        }),
      ).rejects.toThrow("unavailable");

      const old = nativeExplore("site-a");
      for (const data of [
        { name: "Replace with V1", config: legacyMetric() },
        { name: "Replace with portable V2", config: old },
        { cardEdits: [{ action: "upsert", card: old.cards[0], size: "cube" }] },
        { name: "Metadata only" },
      ]) {
        for (const dryRun of [true, false])
          await expect(
            execute("save_resource", {
              ...base,
              action: "update",
              expectedVersion: "1",
              dryRun,
              data,
            }),
          ).rejects.toThrow("unavailable");
      }
      await expect(
        execute("delete_resource", {
          ...base,
          expectedVersion: "1",
          confirmId: id,
        }),
      ).rejects.toThrow("unavailable");
      expect(snapshot(database, id)).toEqual(before);
    } finally {
      database.close();
    }
  });

  it("previews one atomic edit set, rejects detours around V2/CAS, then confirms a matching delete", async () => {
    const { database, env, access } = fixture();
    try {
      const id = "editable";
      const legacy = legacyMetric(["keep", "remove"]);
      insertRow(database, id, legacy, 1);
      const before = snapshot(database, id);
      const card = migrateDashboardConfigV1(legacyMetric(["added"])).cards[0]!;
      const keep = { ...legacy.cards[0]!, title: "Updated on a V1 client" };
      const edits = [
        { action: "upsert", card, size: "cube" },
        { action: "upsert", card: keep },
        { action: "remove", cardId: "remove" },
      ];
      const update = {
        subject: team,
        id,
        action: "update",
        expectedVersion: "1",
        data: { name: "Transformed", cardEdits: edits },
      } as const;
      await expect(
        runDashboardResource(env, access, "save_resource", {
          ...update,
          dryRun: true,
        }),
      ).resolves.toMatchObject({
        valid: true,
        executed: false,
        version: "1",
        preview: {
          cardCount: 2,
          cardsAdded: ["added"],
          cardsRemoved: ["remove"],
          cardsChanged: ["keep"],
          changedFields: ["name", "config"],
          versionReserved: false,
        },
      });
      expect(snapshot(database, id)).toEqual(before);
      const saved = await runDashboardResource(
        env,
        access,
        "save_resource",
        update,
      );
      expect(saved).toMatchObject({ version: "2", data: { configVersion: 2 } });
      const after = snapshot(database, id);
      expect(after).toMatchObject({
        config_version: 2,
        revision: 2,
        name: "Transformed",
      });
      if (typeof after?.config_json !== "string")
        throw Error("Missing saved config");
      const config = dashboardConfigV2Schema.parse(
        JSON.parse(after.config_json),
      );
      expect(config.cards.map(({ id }) => id)).toEqual(["keep", "added"]);
      expect(config.layout.overrides[2]?.order).toEqual(["keep"]);

      await expect(
        runDashboardResource(env, access, "save_resource", update),
      ).rejects.toThrow("conflict");
      await expect(
        runDashboardResource(env, access, "save_resource", {
          ...update,
          expectedVersion: "2",
          data: { cardEdits: [{ action: "upsert", card: keep }] },
        }),
      ).rejects.toThrow("conflict");
      await expect(
        runDashboardResource(env, access, "save_resource", {
          ...update,
          expectedVersion: "2",
          data: { config: legacy },
        }),
      ).rejects.toThrow("conflict");
      await expect(
        runDashboardResource(env, access, "delete_resource", {
          subject: team,
          id,
        }),
      ).resolves.toMatchObject({ preview: true, id, version: "2" });
      await expect(
        runDashboardResource(env, access, "delete_resource", {
          subject: team,
          id,
          expectedVersion: "2",
          confirmId: "other",
        }),
      ).rejects.toThrow("conflict");
      expect(snapshot(database, id)).toEqual(after);
      await expect(
        runDashboardResource(env, access, "delete_resource", {
          subject: team,
          id,
          expectedVersion: "2",
          confirmId: id,
        }),
      ).resolves.toEqual({ deleted: true, id });
      expect(snapshot(database, id)).toBeUndefined();
    } finally {
      database.close();
    }
  });
});

describe("dashboard write and dependency guardrails", () => {
  it("shows precise old slot and responsive-size diagnostics, and converts an at-limit V1 create without its unused options", async () => {
    const { database, env, access } = fixture();
    try {
      const invalid = legacyMetric();
      invalid.cards[0]!.slots.value = { type: null, bindings: [] };
      invalid.layout.items[0]!.size = "tall";
      invalid.layout.overrides[2]!.sizes.views = "tall";
      const create = {
        subject: team,
        action: "create",
        dryRun: true,
        data: { name: "Diagnostic", config: invalid },
      } as const;
      await expect(
        runDashboardResource(env, access, "save_resource", create),
      ).rejects.toMatchObject({
        message: "invalid_input",
        help: { topic: "dashboard", item: "v1" },
        issues: expect.arrayContaining([
          {
            path: ["data", "config", "cards", 0, "slots", "value"],
            reason: "missing-slot",
          },
          {
            path: ["data", "config", "layout", "items", 0, "size"],
            reason: "unsupported-card-size",
          },
          {
            path: [
              "data",
              "config",
              "layout",
              "overrides",
              "2",
              "sizes",
              "views",
            ],
            reason: "unsupported-card-size",
          },
        ]),
      });
      const oversized = legacyMetric();
      oversized.cards[0]!.visualization.options.retained = "";
      const bytes = Buffer.byteLength(JSON.stringify(oversized));
      oversized.cards[0]!.visualization.options.retained = "x".repeat(
        DASHBOARD_LIMITS.configBytes - bytes,
      );
      expect(Buffer.byteLength(JSON.stringify(oversized))).toBe(
        DASHBOARD_LIMITS.configBytes,
      );
      await expect(
        runDashboardResource(env, access, "save_resource", {
          ...create,
          data: { name: "At original limit", config: oversized },
        }),
      ).resolves.toMatchObject({ valid: true, executed: false });
      expect(
        database.prepare("SELECT count(*) AS n FROM dashboards").get(),
      ).toEqual({ n: 0 });
      expect(
        database
          .prepare("SELECT count(*) AS n FROM mcp_resource_create_receipts")
          .get(),
      ).toEqual({ n: 0 });
    } finally {
      database.close();
    }
  });

  it.each(["migrated", "fresh"] as const)(
    "persists and updates a Canvas V2 dashboard above 262,144 bytes via non-dry-run save_resource on a %s database",
    async (schemaSource) => {
      const { database, env, access } = fixture([], schemaSource);
      try {
        const buildLargeCanvasV2 = (prefix: string) => {
          const cards = Array.from({ length: 240 }, (_, index) => ({
            id: `card-${index}`,
            title: `${prefix} card ${index} ${"t".repeat(90)}`,
            description: `${prefix}-${"d".repeat(480)}`,
            queries: [
              {
                id: `q-${index}`,
                kind: "explore" as const,
                source: { type: "site" as const, siteId: "site-a" },
                context: { filterMode: "inherit" as const },
                definition: {
                  source: "visit" as const,
                  measures: [
                    {
                      id: "views",
                      operation: "metric" as const,
                      metric: "views" as const,
                    },
                  ],
                },
              },
            ],
            transforms: [],
            visualization: {
              mode: "preset" as const,
              presetId: "metric" as const,
              presetVersion: 1 as const,
              bindings: {
                value: [{ datasetId: `q-${index}`, fieldId: "views" }],
              },
            },
          }));
          return dashboardConfigV2Schema.parse({
            version: 2,
            defaults: {},
            layout: {
              baseColumns: 6,
              items: cards.map((card) => ({
                cardId: card.id,
                size: "cube" as const,
              })),
            },
            cards,
          });
        };

        const initialConfig = buildLargeCanvasV2("mcp-initial");
        expect(
          Buffer.byteLength(JSON.stringify(initialConfig)),
        ).toBeGreaterThan(262_144);
        expect(
          Buffer.byteLength(JSON.stringify(initialConfig)),
        ).toBeLessThanOrEqual(DASHBOARD_LIMITS.configBytes);

        const created = (await runDashboardResource(
          env,
          access,
          "save_resource",
          {
            subject: team,
            action: "create",
            dryRun: false,
            idempotencyKey: `large-canvas-create-${schemaSource}`,
            data: { name: "Large MCP Canvas", config: initialConfig },
          },
        )) as { data: { id: string }; version: string };
        expect(created.version).toBe("1");
        const inserted = snapshot(database, created.data.id) as {
          config_json: string;
          config_version: number;
          revision: number;
        };
        expect(inserted.config_version).toBe(2);
        expect(inserted.revision).toBe(1);
        expect(inserted.config_json.length).toBeGreaterThan(262_144);

        const updatedConfig = buildLargeCanvasV2("mcp-updated");
        expect(
          Buffer.byteLength(JSON.stringify(updatedConfig)),
        ).toBeGreaterThan(262_144);
        const updated = (await runDashboardResource(
          env,
          access,
          "save_resource",
          {
            subject: team,
            action: "update",
            id: created.data.id,
            expectedVersion: created.version,
            dryRun: false,
            data: { config: updatedConfig },
          },
        )) as { version: string };
        expect(updated.version).toBe("2");
        const persisted = snapshot(database, created.data.id) as {
          config_json: string;
          config_version: number;
          revision: number;
        };
        expect(persisted.config_version).toBe(2);
        expect(persisted.revision).toBe(2);
        expect(persisted.config_json.length).toBeGreaterThan(262_144);
        expect(persisted.config_json).toContain("mcp-updated card 0");
      } finally {
        database.close();
      }
    },
  );

  it("refuses private preview against malformed inputs, missing cards or unreadable storage", async () => {
    const { database, env } = fixture();
    try {
      const id = "00000000-0000-4000-8000-000000000605";
      const config = nativeExplore("site-a");
      insertRow(database, id, config, 2);
      const initial = snapshot(database, id);
      const endpoint = "https://app.example.test/api/private/dashboards/" + id;
      const session = {
        userId: "owner",
        username: "owner",
        displayName: "Owner",
        systemRole: "user",
        exp: 9_999_999_999,
      } as const;
      const query = "?configVersion=2&view=data&cardId=";
      const invoke = async (suffix: string, options?: RequestInit) =>
        handleDashboards(new Request(endpoint + query + suffix, options), env, {
          session,
          dashboardId: id,
        });
      const bad = await invoke("explore", {
        method: "POST",
        body: "{not-json",
      });
      expect(bad.status).toBe(400);
      expect((await invoke("explore&cardId=other")).status).toBe(400);
      expect((await invoke("missing")).status).toBe(404);
      const draft = structuredClone(config);
      draft.defaults.filterDsl = "invalid DSL";
      const rejected = await invoke("explore", {
        method: "POST",
        body: JSON.stringify({ config: draft }),
      });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({
        error: { code: "invalid_dashboard" },
      });
      expect(snapshot(database, id)).toEqual(initial);
      database
        .prepare("UPDATE dashboards SET config_json=? WHERE id=?")
        .run("not-json", id);
      expect((await invoke("explore")).status).toBe(422);
    } finally {
      database.close();
    }
  });

  it("matches actual typed goal operands in V1 and in its converted card", () => {
    const config = legacyMetric();
    const slot = config.cards[0]!.slots.value!;
    const target = { type: "goal", siteId: "site-a", id: "checkout" } as const;
    slot.type = {
      definitionId: "calculated",
      shape: "scalar",
      semanticParams: {
        formula: "A + B",
        operands: {
          A: {
            definitionId: "goal.converted",
            goalId: "checkout",
            source: { type: "site", siteId: "site-a" },
          },
          B: { definitionId: "traffic.views", source: "inherit" },
          C: {
            definitionId: "goal.converted",
            goalId: "checkout",
            source: { type: "site", siteId: "site-b" },
          },
        },
      },
    };
    const expected = [
      {
        cardId: "views",
        slotId: "value",
        bindingId: "views-binding",
        operand: "A",
      },
    ];
    expect(dashboardReferences(config, target)).toEqual(expected);
    const migrated = migrateDashboardConfigV1(config);
    const goal = migrated.cards[0]!.queries[0]!;
    expect(dashboardReferences(migrated, target)).toEqual([
      { cardId: "views", slotId: "queries", bindingId: goal.id },
      {
        cardId: "views",
        slotId: "views-binding",
        bindingId: goal.id,
        operand: "A",
      },
    ]);
    expect(
      dashboardReferences(migrated, { ...target, siteId: "site-b" }),
    ).toEqual([]);
  });

  it("scans authorized stored bindings even when the V2 tile omits them", async () => {
    const { database, env, access } = fixture();
    try {
      const config = legacyMetric();
      const slot = config.cards[0]!.slots.value!;
      slot.type!.definitionId = "goal.converted";
      slot.bindings[0]!.sourceParams.goalId = "first";
      slot.bindings.push({
        ...slot.bindings[0]!,
        id: "second",
        sourceParams: { goalId: "checkout" },
      });
      const target = {
        type: "goal" as const,
        siteId: "site-a",
        id: "checkout",
      };
      expect(
        dashboardReferences(migrateDashboardConfigV1(config), target),
      ).toEqual([]);
      insertRow(database, "legacy", config, 1);
      const before = snapshot(database, "legacy");
      const hidden = structuredClone(config);
      // Only the omitted binding is inaccessible. Authorize the stored graph
      // before reporting even the visible first binding.
      const hiddenBindings = hidden.cards[0]!.slots.value!.bindings;
      hiddenBindings[0]!.sourceParams.goalId = target.id;
      hiddenBindings[1]!.source = { type: "site", siteId: "forbidden" };
      insertRow(database, "hidden", hidden, 1);
      const scan = await scanVisibleDashboardReferences(
        env,
        access,
        team.id,
        target,
        new AbortController().signal,
      );
      expect(scan.items).toEqual([
        expect.objectContaining({ dashboardId: "legacy", bindingId: "second" }),
      ]);
      expect(snapshot(database, "legacy")).toEqual(before);
    } finally {
      database.close();
    }
  });

  it("caps the visible dependency scan before it exposes extra bindings or claims completeness", async () => {
    const { database, env, access } = fixture();
    try {
      const config = legacyMetric(
        Array.from({ length: 26 }, (_, index) => "metric-" + index),
      );
      for (const card of config.cards) {
        const slot = card.slots.value!;
        slot.type!.definitionId = "goal.converted";
        slot.bindings[0]!.sourceParams.goalId = "checkout";
      }
      insertRow(database, "many", migrateDashboardConfigV1(config), 2);
      const result = await scanVisibleDashboardReferences(
        env,
        access,
        team.id,
        { type: "goal", siteId: "site-a", id: "checkout" },
        new AbortController().signal,
      );
      expect(result).toMatchObject({
        complete: false,
        matchLimitReached: true,
      });
      expect(result.items).toHaveLength(24);
      expect(
        new Set(result.items.map(({ dashboardId }) => dashboardId)),
      ).toEqual(new Set(["many"]));
      expect(result.items.map(({ cardId }) => cardId)).toEqual(
        config.cards.slice(0, 24).map(({ id }) => id),
      );
    } finally {
      database.close();
    }
  });

  it("requires the capability for whole-team sources and the stored site for a personal edit", async () => {
    const { database, env, access } = fixture();
    try {
      const legacy = legacyMetric();
      legacy.cards[0]!.slots.value!.bindings[0]!.source = {
        type: "team",
        teamId: team.id,
      };
      const proposed = {
        subject: personal,
        action: "create",
        dryRun: true,
        data: { name: "Team aggregate", config: legacy },
      } as const;
      await expect(
        runDashboardResource(
          env,
          { ...access, allowWholeTeam: false },
          "save_resource",
          proposed,
        ),
      ).rejects.toThrow("denied");
      const other = legacyMetric();
      other.cards[0]!.slots.value!.bindings[0]!.source = {
        type: "site",
        siteId: "missing-site",
      };
      await expect(
        runDashboardResource(env, access, "save_resource", {
          ...proposed,
          data: { name: "Missing project", config: other },
        }),
      ).rejects.toThrow("denied");
      expect(
        database.prepare("SELECT count(*) AS n FROM dashboards").get(),
      ).toEqual({ n: 0 });
    } finally {
      database.close();
    }
  });
});

describe("Dashboard admission coverage margin", () => {
  const session = {
    userId: "owner",
    username: "owner",
    displayName: "Owner",
    systemRole: "user",
    exp: 9_999_999_999,
  } as const;

  async function createPrivate(
    env: Env,
    config: unknown,
    who: Parameters<typeof handleDashboards>[2]["session"] = session,
  ) {
    return handleDashboards(
      new Request("https://app.example.test/api/private/dashboards", {
        method: "POST",
        body: JSON.stringify({
          teamId: team.id,
          name: "Admission fixture",
          visibility: "private",
          config,
        }),
      }),
      env,
      { session: who },
    );
  }

  it("rejects unsupported R01 specs identically in Web and resource dry-run/save", async () => {
    const { database, env, access } = fixture();
    const r = (fieldId: string) => ({ datasetId: "visit-query", fieldId });
    const x = r("time"),
      y = r("count");
    const layer = (mark: string, channels: object, extra = {}) => ({
      id: mark,
      mark,
      channels,
      ...extra,
    });
    const setup = (overrides: object) => {
      const input = nativeExplore("site-a");
      input.layout.items[0]!.size = "bigCube";
      return dashboardConfigV2Schema.parse({
        ...input,
        cards: input.cards.map((card) => ({
          ...card,
          queries: card.queries.map((query) =>
            query.kind === "explore"
              ? {
                  ...query,
                  definition: {
                    ...query.definition,
                    interval: "day",
                    dimensions: [
                      {
                        id: "time",
                        field: { kind: "visit", field: "visitedAt" },
                      },
                      {
                        id: "country",
                        field: { kind: "visit", field: "country" },
                      },
                    ],
                  },
                }
              : query,
          ),
          visualization: {
            mode: "spec",
            specVersion: 1,
            coordinate: "cartesian",
            ...overrides,
          },
        })),
      });
    };
    const cases = [
      [{ layers: [] }, ["layers"], "ROLE_REQUIRED"],
      [
        { layers: [layer("line", { x })] },
        ["layers", 0, "channels", "y"],
        "ROLE_REQUIRED",
      ],
      [
        { layers: [layer("line", { x, y, series: x })] },
        ["layers", 0, "channels", "series"],
        "ROLE_FORBIDDEN",
      ],
      [
        { layers: [layer("band", {}, { reference: { value: 1 } })] },
        ["layers", 0, "reference"],
        "MARK_NOT_SUPPORTED",
      ],
      [
        {
          layers: [layer("bar", { x, y })],
          scales: [
            { axis: "left", type: "linear", domain: { min: 1, max: 5 } },
          ],
        },
        ["scales", 0, "domain"],
        "SCALE_DOMAIN",
      ],
      [
        { coordinate: "radial", layers: [layer("text", { y })] },
        ["layers"],
        "MARK_NOT_SUPPORTED",
      ],
      [
        { layers: [layer("line", { x, y: r("missingDeclaredMeasure") })] },
        ["layers", 0, "channels", "y"],
        "FIELD_UNKNOWN",
      ],
      [
        { layers: [layer("line", { x, y: r("country") })] },
        ["layers", 0, "channels", "y"],
        "FIELD_TYPE",
      ],
      [
        {
          coordinate: "funnel",
          specialized: { kind: "funnel", datasetId: x.datasetId },
        },
        ["specialized", "datasetId"],
        "FIELD_TYPE",
      ],
    ] as const;
    try {
      for (const [visual, path, code] of cases) {
        const config = setup(visual);
        const fullPath = ["cards", 0, "visualization", ...path];
        const response = await createPrivate(env, config);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: {
            code: "dashboard_incomplete_card",
            issues: expect.arrayContaining([
              { path: fullPath, code, suggestion: expect.any(String) },
            ]),
          },
        });
        for (const dryRun of [true, false])
          await expect(
            runDashboardResource(env, access, "save_resource", {
              subject: team,
              action: "create",
              dryRun,
              data: { name: "R01", config },
            }),
          ).rejects.toMatchObject({
            issues: expect.arrayContaining([
              {
                path: ["data", "config", ...fullPath],
                reason: code,
                suggestion: expect.any(String),
              },
            ]),
          });
      }
      expect(
        database.prepare("SELECT count(*) AS n FROM dashboards").get(),
      ).toEqual({ n: 0 });

      const config = setup({
        layers: [layer("line", { x, y }), layer("area", { x, y })],
        composition: { kind: "facet", by: r("country"), visible: 2 },
      });
      const response = await createPrivate(env, config);
      expect(response.status).toBe(201);
      await expect(
        runDashboardResource(env, access, "save_resource", {
          subject: team,
          action: "create",
          dryRun: true,
          data: { name: "Both layers", config },
        }),
      ).resolves.toMatchObject({ valid: true, executed: false });
    } finally {
      database.close();
    }
  });

  function category() {
    const config = legacyMetric();
    const card = config.cards[0]!;
    card.visualization = { type: "category-bar", options: {} };
    const slot = card.slots.value!;
    slot.type = {
      definitionId: "traffic.views",
      shape: "category-series",
      semanticParams: { dimension: "unknown-dimension" },
    };
    card.slots = { series: slot };
    config.layout.items[0]!.size = "fat";
    config.layout.overrides[2]!.sizes.views = "fat";
    return config;
  }

  function goal() {
    const config = legacyMetric();
    config.cards[0]!.slots.value!.type!.definitionId = "goal.converted";
    return config;
  }

  function funnel() {
    const config = legacyMetric();
    const card = config.cards[0]!;
    card.visualization = { type: "funnel", options: {} };
    const slot = card.slots.value!;
    slot.type = {
      definitionId: "funnel.steps",
      shape: "ordered-steps",
      semanticParams: {},
    };
    card.slots = { steps: slot };
    config.layout.items[0]!.size = "fat";
    config.layout.overrides[2]!.sizes.views = "fat";
    return config;
  }

  it("rejects oversized or malformed saved-card GET selection without changing its persisted configuration", async () => {
    const { database, env } = fixture();
    try {
      const id = "00000000-0000-4000-8000-000000000666";
      const config = nativeExplore("site-a");
      insertRow(database, id, config, 2);
      const before = snapshot(database, id);
      for (const [key, value] of [
        [
          "timeRange",
          " ".repeat(2049) + '{"kind":"preset","preset":"last_7_days"}',
        ],
        ["reference", " ".repeat(6 * 65_536 + 129) + '{"mode":"previous"}'],
        ["reference", '{"mode":"previous"'],
      ] as const) {
        const params = new URLSearchParams({
          configVersion: "2",
          view: "data",
          cardId: "explore",
        });
        params.set(key, value);
        const response = await handleDashboards(
          new Request(
            "https://app.example.test/api/private/dashboards/" +
              id +
              "?" +
              params,
          ),
          env,
          { session, dashboardId: id },
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: { code: "invalid_dashboard" },
        });
      }
      expect(snapshot(database, id)).toEqual(before);
    } finally {
      database.close();
    }
  });

  it("rejects incompatible dimensions or missing resource identifiers before admitting V1 and native V2 writes", async () => {
    const { database, env, access } = fixture();
    try {
      for (const legacy of [category(), goal(), funnel()]) {
        const oldAttempt = await createPrivate(env, legacy);
        expect(oldAttempt.status).toBe(400);
        expect(await oldAttempt.json()).toMatchObject({
          error: { code: "invalid_dashboard" },
        });
        const native = migrateDashboardConfigV1(legacy);
        const newAttempt = await createPrivate(env, native);
        expect(newAttempt.status).toBe(400);
        expect(await newAttempt.json()).toMatchObject({
          error: { code: "invalid_dashboard" },
        });
      }

      const badGoal = goal();
      badGoal.cards[0]!.slots.value!.bindings[0]!.sourceParams.goalId = " ";
      const invalid = migrateDashboardConfigV1(badGoal);
      await expect(
        runDashboardResource(env, access, "save_resource", {
          subject: team,
          action: "create",
          dryRun: true,
          data: { name: "Invalid goal", config: invalid },
        }),
      ).rejects.toMatchObject({
        issues: [
          {
            path: expect.arrayContaining(["queries", "sourceParams", "goalId"]),
            reason: "QUERY_INVALID",
            suggestion: "goal.converted needs the id of a goal.",
          },
        ],
      });
      await expect(
        runDashboardResource(env, access, "save_resource", {
          subject: team,
          id: "cannot-overwrite",
          action: "create",
          dryRun: true,
          data: { name: "False create", config: nativeExplore("site-a") },
        }),
      ).rejects.toThrow("invalid_input");
      expect(
        database.prepare("SELECT count(*) AS n FROM dashboards").get(),
      ).toEqual({ n: 0 });
    } finally {
      database.close();
    }
  });

  it("validates every V1 formula operand even when it isn't referenced by the expression", async () => {
    const { database, env } = fixture();
    try {
      const other = {
        ...session,
        userId: "other",
        username: "other",
        displayName: "Other",
      };
      const settings = legacyMetric();
      const slot = settings.cards[0]!.slots.value!;
      slot.type = {
        definitionId: "calculated",
        shape: "scalar",
        semanticParams: {
          formula: "A",
          operands: {
            A: { definitionId: "traffic.views" },
            B: {
              definitionId: "traffic.views",
              source: { type: "site", siteId: "site-b" },
            },
          },
        },
      };
      const denied = await createPrivate(env, settings, other);
      expect(denied.status).toBe(400);
      expect(await denied.json()).toMatchObject({
        error: { code: "dashboard_source_out_of_scope" },
      });
      for (const operand of [
        { definitionId: "goal.converted" },
        { definitionId: "traffic.views", filterDsl: "not valid DSL" },
      ]) {
        slot.type.semanticParams = {
          formula: "A",
          operands: { A: { definitionId: "traffic.views" }, B: operand },
        };
        const invalid = await createPrivate(env, settings);
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toMatchObject({
          error: { code: "invalid_dashboard" },
        });
      }
      expect(
        database.prepare("SELECT count(*) AS n FROM dashboards").get(),
      ).toEqual({ n: 0 });
      slot.type.semanticParams = {
        formula: "A",
        operands: { A: { definitionId: "traffic.views" } },
      };
      expect((await createPrivate(env, settings, other)).status).toBe(201);
    } finally {
      database.close();
    }
  });
});

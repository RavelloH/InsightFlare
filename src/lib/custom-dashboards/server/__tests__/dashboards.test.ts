import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { dispatchApiV1CoreRoute } from "@/lib/api-v1/application/core-dispatcher";
import {
  DASHBOARD_CONFIG_VERSION,
  dashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config";
import { demoOverviewConfig } from "@/lib/custom-dashboards/demo/store";
import { handleDashboards } from "@/lib/custom-dashboards/server/dashboards";
import { scanVisibleDashboardReferences } from "@/lib/custom-dashboards/server/references";
import {
  type DashboardAccess,
  runDashboardResource,
} from "@/lib/custom-dashboards/server/resource-service";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

const databases = new Set<DatabaseSync>();
afterEach(() => {
  for (const database of databases) database.close();
  databases.clear();
});

function session(userId: string): EdgeSessionClaims {
  return {
    userId,
    username: userId,
    displayName: userId,
    systemRole: "user",
    exp: 9_999_999_999,
  };
}

function fixture() {
  const database = createMigratedDatabase();
  databases.add(database);
  const user = database.prepare(
    "INSERT INTO users (id,email,username,name) VALUES (?,?,?,?)",
  );
  for (const id of ["owner", "admin", "member", "limited", "outsider"])
    user.run(id, `${id}@example.test`, id, id.toUpperCase());
  const team = database.prepare(
    "INSERT INTO teams (id,name,slug,owner_user_id) VALUES (?,?,?,?)",
  );
  team.run("team-a", "A", "a", "owner");
  team.run("team-b", "B", "b", "outsider");
  const member = database.prepare(
    "INSERT INTO team_members (team_id,user_id,role,site_ids_json) VALUES (?,?,?,?)",
  );
  member.run("team-a", "owner", "owner", "[]");
  member.run("team-a", "admin", "admin", "[]");
  member.run("team-a", "member", "member", "[]");
  member.run("team-a", "limited", "member", '["site-a1"]');
  member.run("team-b", "outsider", "owner", "[]");
  const site = database.prepare(
    "INSERT INTO sites (id,team_id,name,domain) VALUES (?,?,?,?)",
  );
  site.run("site-a1", "team-a", "A1", "a1.test");
  site.run("site-a2", "team-a", "A2", "a2.test");
  site.run("site-b1", "team-b", "B1", "b1.test");
  const env = { DB: createSqliteD1Database(database) } as unknown as Env;
  return { database, env };
}

function configFor(siteId: string) {
  const config = demoOverviewConfig();
  return {
    ...config,
    cards: config.cards.map((card) => ({
      ...card,
      slots: Object.fromEntries(
        Object.entries(card.slots).map(([key, slot]) => [
          key,
          {
            ...slot,
            bindings: slot.bindings.map((binding) => ({
              ...binding,
              source: { type: "site", siteId },
            })),
          },
        ]),
      ),
    })),
  };
}

async function call(
  env: Env,
  userId: string,
  method: string,
  options: { id?: string; body?: unknown; query?: string } = {},
) {
  const response = await handleDashboards(
    new Request(
      `https://app.test/api/private/dashboards${options.id ? `/${options.id}` : ""}${options.query ?? ""}`,
      {
        method,
        ...(options.body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(options.body),
            }),
      },
    ),
    env,
    { session: session(userId), dashboardId: options.id },
  );
  return {
    status: response.status,
    json: (await response.json()) as Record<string, any>,
  };
}

async function createTeamDashboard(
  env: Env,
  userId: string,
  visibility: "private" | "team",
  siteId = "site-a1",
) {
  const created = await call(env, userId, "POST", {
    body: {
      teamId: "team-a",
      name: `${userId} ${visibility}`,
      visibility,
      config: configFor(siteId),
    },
  });
  expect(created.status).toBe(201);
  return created.json.dashboard as { id: string; revision: number };
}

describe("dashboard resource API", () => {
  it("validates more than 100 distinct sites without exceeding the D1 parameter limit", async () => {
    const { env, database } = fixture();
    const insert = database.prepare(
      "INSERT INTO sites (id,team_id,name,domain) VALUES (?,?,?,?)",
    );
    const siteIds = Array.from({ length: 105 }, (_, i) => `bulk-${i}`);
    for (const id of siteIds) insert.run(id, "team-a", id, `${id}.test`);
    const config = configFor("site-a1");
    const cards = config.cards.slice(0, 3).map((card, i) => ({
      ...card,
      visualization: { type: "metric", options: {} },
      slots: {
        value: {
          type: {
            definitionId: "traffic.views",
            shape: "scalar",
            semanticParams: {},
          },
          bindings: [
            {
              id: `bulk-b${i}`,
              source: {
                type: "sites",
                siteIds: siteIds.slice(i * 35, (i + 1) * 35),
              },
              context: { filterMode: "inherit" },
            },
          ],
        },
      },
    }));
    const result = await call(env, "owner", "POST", {
      body: {
        teamId: "team-a",
        name: "Large source",
        config: {
          ...config,
          cards,
          layout: {
            baseColumns: 6,
            items: cards.map((card) => ({ cardId: card.id, size: "cube" })),
          },
        },
      },
    });
    expect(result.status).toBe(201);
  });

  it("rejects unknown definitions and invalid default filters on direct writes", async () => {
    const { env } = fixture();
    const config = configFor("site-a1");
    const unknown = {
      ...config,
      cards: config.cards.map((card, i) =>
        i === 0
          ? {
              ...card,
              slots: {
                value: {
                  ...card.slots.value,
                  type: {
                    ...card.slots.value?.type,
                    definitionId: "traffic.unknown",
                  },
                },
              },
            }
          : card,
      ),
    };
    const badFilter = {
      ...config,
      defaults: { ...config.defaults, filterDsl: "((" },
    };
    for (const candidate of [unknown, badFilter]) {
      const result = await call(env, "owner", "POST", {
        body: { teamId: "team-a", name: "Invalid", config: candidate },
      });
      expect(result.status).toBe(400);
      expect(result.json.error.code).toBe("invalid_dashboard");
    }
  });

  it("keeps personal dashboards private to their owner", async () => {
    const { env } = fixture();
    const created = await call(env, "member", "POST", {
      body: { teamId: null, name: "Mine", config: configFor("site-a2") },
    });
    expect(created.status).toBe(201);
    expect(created.json.dashboard).toMatchObject({
      teamId: null,
      visibility: "private",
      isOwner: true,
      revision: 1,
    });
    const id = created.json.dashboard.id as string;
    expect((await call(env, "member", "GET")).json.items).toHaveLength(1);
    expect((await call(env, "owner", "GET")).json.items).toHaveLength(0);
    expect((await call(env, "owner", "GET", { id })).status).toBe(404);
    const shared = await call(env, "member", "POST", {
      body: {
        teamId: null,
        name: "Shared?",
        visibility: "team",
        config: configFor("site-a2"),
      },
    });
    expect(shared.status).toBe(400);
  });

  it("lists shared team dashboards to members but not private ones", async () => {
    const { env } = fixture();
    await createTeamDashboard(env, "member", "private");
    const shared = await createTeamDashboard(env, "member", "team");
    const seen = await call(env, "admin", "GET", { query: "?teamId=team-a" });
    expect(seen.json.items.map((item: { id: string }) => item.id)).toEqual([
      shared.id,
    ]);
    expect(seen.json.items[0]).toMatchObject({
      isOwner: false,
      canEdit: false,
      canDelete: true,
      ownerName: "MEMBER",
    });
    expect(seen.json.items[0].config).toBeUndefined();
    expect(
      (await call(env, "outsider", "GET", { query: "?teamId=team-a" })).status,
    ).toBe(404);
    expect((await call(env, "outsider", "GET", { id: shared.id })).status).toBe(
      404,
    );
  });

  it("rejects new sources outside the dashboard scope or the author's access", async () => {
    const { env } = fixture();
    const otherTeamSite = await call(env, "member", "POST", {
      body: { teamId: "team-a", name: "x", config: configFor("site-b1") },
    });
    const restricted = await call(env, "limited", "POST", {
      body: { teamId: "team-a", name: "x", config: configFor("site-a2") },
    });
    const personalForeign = await call(env, "member", "POST", {
      body: { teamId: null, name: "x", config: configFor("site-b1") },
    });
    const missing = await call(env, "member", "POST", {
      body: { teamId: "team-a", name: "x", config: configFor("ghost") },
    });
    for (const result of [otherTeamSite, restricted, personalForeign, missing])
      expect(result.json.error.code).toBe("dashboard_source_out_of_scope");
    expect(
      (
        await call(env, "limited", "POST", {
          body: { teamId: "team-a", name: "x", config: configFor("site-a1") },
        })
      ).status,
    ).toBe(201);
  });

  it("keeps already-saved sources editable after access is revoked", async () => {
    const { database, env } = fixture();
    const dashboard = await createTeamDashboard(
      env,
      "member",
      "private",
      "site-a2",
    );
    database
      .prepare(
        "UPDATE team_members SET site_ids_json = ? WHERE team_id = ? AND user_id = ?",
      )
      .run('["site-a1"]', "team-a", "member");
    const renamed = await call(env, "member", "PATCH", {
      id: dashboard.id,
      body: {
        expectedRevision: 1,
        name: "Renamed",
        config: configFor("site-a2"),
      },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.json.dashboard.revision).toBe(2);
    const existing = renamed.json.dashboard.config;
    const copy = structuredClone(existing.cards[0]);
    copy.id = "stale-copy";
    for (const slot of Object.values(copy.slots) as Array<{
      bindings: Array<{ id: string }>;
    }>)
      for (const binding of slot.bindings) binding.id += "-copy";
    existing.cards.push(copy);
    existing.layout.items.push({
      cardId: copy.id,
      size: existing.layout.items[0].size,
    });
    const added = await call(env, "member", "PATCH", {
      id: dashboard.id,
      body: { expectedRevision: 2, config: existing },
    });
    expect(added.json.error.code).toBe("dashboard_source_out_of_scope");
  });

  it("rejects future config versions on read and update without changing the row", async () => {
    const { database, env } = fixture();
    const dashboard = await createTeamDashboard(env, "member", "private");
    database
      .prepare("UPDATE dashboards SET config_version = 999 WHERE id = ?")
      .run(dashboard.id);
    expect(
      (await call(env, "member", "GET", { id: dashboard.id })).status,
    ).toBe(422);
    expect(
      (
        await call(env, "member", "PATCH", {
          id: dashboard.id,
          body: { expectedRevision: 1, config: configFor("site-a1") },
        })
      ).status,
    ).toBe(422);
    expect(
      database
        .prepare("SELECT config_version,revision FROM dashboards WHERE id = ?")
        .get(dashboard.id),
    ).toMatchObject({ config_version: 999, revision: 1 });
  });

  it("refuses incomplete cards and unsupported sizes", async () => {
    const { env } = fixture();
    const config = configFor("site-a1");
    const incomplete = {
      ...config,
      cards: config.cards.map((card, index) =>
        index === 0
          ? { ...card, slots: { value: { type: null, bindings: [] } } }
          : card,
      ),
    };
    const badSize = {
      ...config,
      layout: {
        ...config.layout,
        items: config.layout.items.map((item, index) =>
          index === 0 ? { ...item, size: "tall" } : item,
        ),
      },
    };
    const first = await call(env, "member", "POST", {
      body: { teamId: "team-a", name: "x", config: incomplete },
    });
    const second = await call(env, "member", "POST", {
      body: { teamId: "team-a", name: "x", config: badSize },
    });
    expect(first.json.error.code).toBe("dashboard_incomplete_card");
    expect(second.json.error.code).toBe("invalid_dashboard");
    const empty = await call(env, "member", "POST", {
      body: {
        teamId: "team-a",
        name: "Empty",
        config: {
          defaults: {},
          cards: [],
          layout: { baseColumns: 6, items: [] },
        },
      },
    });
    expect(empty.status).toBe(201);
  });

  it("uses optimistic revisions and owner-only edits", async () => {
    const { env } = fixture();
    const dashboard = await createTeamDashboard(env, "member", "team");
    const first = await call(env, "member", "PATCH", {
      id: dashboard.id,
      body: { expectedRevision: 1, name: "One" },
    });
    const stale = await call(env, "member", "PATCH", {
      id: dashboard.id,
      body: { expectedRevision: 1, name: "Two" },
    });
    const byManager = await call(env, "owner", "PATCH", {
      id: dashboard.id,
      body: { expectedRevision: 2, name: "Hijack" },
    });
    expect(first.status).toBe(200);
    expect(stale.status).toBe(409);
    expect(stale.json.error).toMatchObject({
      code: "dashboard_revision_conflict",
      currentRevision: 2,
    });
    expect(byManager.status).toBe(403);
    expect(
      (await call(env, "member", "GET", { id: dashboard.id })).json.dashboard
        .name,
    ).toBe("One");
  });

  it("lets managers delete shared dashboards but not edit or see private ones", async () => {
    const { env } = fixture();
    const shared = await createTeamDashboard(env, "member", "team");
    const privateOne = await createTeamDashboard(env, "member", "private");
    expect(
      (await call(env, "limited", "DELETE", { id: shared.id })).status,
    ).toBe(403);
    expect(
      (await call(env, "admin", "DELETE", { id: privateOne.id })).status,
    ).toBe(404);
    expect((await call(env, "admin", "DELETE", { id: shared.id })).status).toBe(
      200,
    );
    expect((await call(env, "member", "GET", { id: shared.id })).status).toBe(
      404,
    );
    expect(
      (await call(env, "member", "DELETE", { id: privateOne.id })).status,
    ).toBe(200);
  });

  it("answers malformed ids and bodies without touching storage", async () => {
    const { env } = fixture();
    expect((await call(env, "member", "GET", { id: "nope" })).status).toBe(404);
    expect(
      (await call(env, "member", "POST", { body: { teamId: null } })).status,
    ).toBe(400);
    expect((await call(env, "member", "PUT")).status).toBe(405);
  });

  it("scopes team and multi-site sources", async () => {
    const { env } = fixture();
    const withSource = (source: object) => {
      const config = configFor("site-a1");
      return {
        ...config,
        cards: config.cards.map((card) => ({
          ...card,
          slots: Object.fromEntries(
            Object.entries(card.slots).map(([key, slot]) => [
              key,
              {
                ...slot,
                bindings: slot.bindings.map((binding) => ({
                  ...binding,
                  source,
                })),
              },
            ]),
          ),
        })),
      };
    };
    const post = (userId: string, teamId: string | null, source: object) =>
      call(env, userId, "POST", {
        body: { teamId, name: "x", config: withSource(source) },
      });
    expect(
      (await post("member", "team-a", { type: "team", teamId: "team-a" }))
        .status,
    ).toBe(201);
    expect(
      (await post("member", "team-a", { type: "team", teamId: "team-b" })).json
        .error.code,
    ).toBe("dashboard_source_out_of_scope");
    expect(
      (
        await post("member", null, {
          type: "sites",
          siteIds: ["site-a1", "site-a2"],
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await post("limited", null, {
          type: "sites",
          siteIds: ["site-a1", "site-a2"],
        })
      ).json.error.code,
    ).toBe("dashboard_source_out_of_scope");
    expect(
      (await post("member", null, { type: "team", teamId: "team-b" })).json
        .error.code,
    ).toBe("dashboard_source_out_of_scope");
  });

  it("validates updates: sharing, sources, completeness and bodies", async () => {
    const { env } = fixture();
    const personal = await call(env, "member", "POST", {
      body: { teamId: null, name: "Mine", config: configFor("site-a1") },
    });
    const id = personal.json.dashboard.id as string;
    const patch = (body: unknown) => call(env, "member", "PATCH", { id, body });
    expect(
      (await patch({ expectedRevision: 1, visibility: "team" })).status,
    ).toBe(400);
    expect(
      (await patch({ expectedRevision: 1, config: configFor("site-b1") })).json
        .error.code,
    ).toBe("dashboard_source_out_of_scope");
    const config = configFor("site-a1");
    expect(
      (
        await patch({
          expectedRevision: 1,
          config: {
            ...config,
            cards: config.cards.map((card, index) =>
              index
                ? card
                : { ...card, slots: { value: { type: null, bindings: [] } } },
            ),
          },
        })
      ).json.error.code,
    ).toBe("dashboard_incomplete_card");
    expect((await patch({ expectedRevision: 0 })).status).toBe(400);
    // Revision-only updates would bump the revision without a change.
    expect((await patch({ expectedRevision: 1 })).status).toBe(400);
    // Fixed operand sources are scope-checked like binding sources.
    const calculated = (operandSiteId: string) => ({
      ...config,
      cards: config.cards.map((card, index) =>
        index
          ? card
          : {
              ...card,
              slots: {
                value: {
                  type: {
                    definitionId: "calculated",
                    shape: "scalar",
                    semanticParams: {
                      operands: {
                        A: { definitionId: "traffic.views" },
                        B: {
                          definitionId: "traffic.visitors",
                          source: { type: "site", siteId: operandSiteId },
                        },
                      },
                      formula: "A / B",
                    },
                  },
                  bindings: card.slots.value?.bindings ?? [],
                },
              },
            },
      ),
    });
    expect(
      (await patch({ expectedRevision: 1, config: calculated("site-b1") })).json
        .error.code,
    ).toBe("dashboard_source_out_of_scope");
    expect(
      (await patch({ expectedRevision: 1, config: calculated("site-a1") }))
        .status,
    ).toBe(200);
    const team = await createTeamDashboard(env, "member", "private");
    const shared = await call(env, "member", "PATCH", {
      id: team.id,
      body: {
        expectedRevision: 1,
        visibility: "team",
        description: "d",
        icon: "chart",
      },
    });
    expect(shared.json.dashboard).toMatchObject({
      visibility: "team",
      description: "d",
      icon: "chart",
    });

    const raw = (body: string, headers: Record<string, string> = {}) =>
      handleDashboards(
        new Request("https://app.test/api/private/dashboards", {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        env,
        { session: session("member") },
      );
    expect((await raw("{not json")).status).toBe(400);
    expect((await raw("x".repeat(300 * 1024))).status).toBe(413);
  });

  it("reports corrupted stored configs instead of crashing", async () => {
    const { database, env } = fixture();
    const dashboard = await createTeamDashboard(env, "member", "private");
    database
      .prepare("UPDATE dashboards SET config_json = ? WHERE id = ?")
      .run('{"cards":1}', dashboard.id);
    expect(
      (await call(env, "member", "GET", { id: dashboard.id })).status,
    ).toBe(422);
    expect(
      (await call(env, "member", "GET", { query: "?teamId=team-a" })).json
        .items,
    ).toHaveLength(1);
  });
});

describe("shared dashboard application service", () => {
  const personal = { type: "personal" } as const;
  const team = { type: "team", id: "team-a" } as const;
  const scopes = ["analysis:read", "analysis:write"];
  const access: DashboardAccess = {
    userId: "owner",
    grantId: "grant",
    scopes,
    allowWholeTeam: true,
    resolveTeam: async (id) =>
      id === "team-a" ? { siteIds: ["site-a1", "site-a2"], scopes } : null,
  };
  function metricConfig(teamIds: string[]) {
    return dashboardConfigSchema.parse({
      defaults: {},
      cards: teamIds.map((teamId, i) => ({
        id: "card-" + i,
        title: "Views",
        visualization: { type: "metric", options: {} },
        slots: {
          value: {
            type: {
              definitionId: "traffic.views",
              shape: "scalar",
              semanticParams: {},
            },
            bindings: [
              {
                id: "binding-" + i,
                source: { type: "team", teamId },
                context: { filterMode: "inherit" },
              },
            ],
          },
        },
      })),
      layout: {
        baseColumns: 6,
        items: teamIds.map((_, i) => ({ cardId: "card-" + i, size: "cube" })),
        overrides: {},
      },
    });
  }
  it("limits reference scans to visible dashboards and independently authorized sources", async () => {
    const { env, database } = fixture();
    const config = metricConfig(["team-a"]);
    const slot = config.cards[0].slots.value;
    slot.type!.definitionId = "goal.converted";
    slot.bindings[0].source = { type: "site", siteId: "site-a1" };
    slot.bindings[0].sourceParams = { goalId: "target" };
    const insert = database.prepare(
      "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,?,?,?,?,?,?,1)",
    );
    const add = (
      id: string,
      user: string,
      teamId: string | null,
      visibility: string,
      body = config,
    ) =>
      insert.run(
        id,
        user,
        teamId,
        visibility,
        id,
        JSON.stringify(body),
        DASHBOARD_CONFIG_VERSION,
      );
    add("a-personal", "owner", null, "private");
    add("b-private-other", "member", "team-a", "private");
    add("c-visible-team", "member", "team-a", "team");
    const inaccessible = structuredClone(config);
    const extra = structuredClone(config.cards[0]);
    extra.id = "outside-card";
    extra.slots.value.bindings[0].id = "outside-binding";
    extra.slots.value.bindings[0].source = { type: "site", siteId: "site-a2" };
    inaccessible.cards.push(extra);
    inaccessible.layout.items.push({ cardId: extra.id, size: "cube" });
    add("d-hidden-source", "owner", "team-a", "team", inaccessible);
    add("e-private-other", "member", null, "private");
    const limitedAccess = {
      ...access,
      allowWholeTeam: false,
      resolveTeam: async (id: string) =>
        id === "team-a" ? { siteIds: ["site-a1"], scopes } : null,
    };
    const target = { type: "goal" as const, siteId: "site-a1", id: "target" };
    const result = await scanVisibleDashboardReferences(
      env,
      limitedAccess,
      "team-a",
      target,
      new AbortController().signal,
    );
    expect(result.complete).toBe(false);
    expect(result.items.map((item) => item.dashboardId).sort()).toEqual([
      "a-personal",
      "c-visible-team",
    ]);
    expect(JSON.stringify(result)).not.toMatch(
      /private-other|hidden-source|outside-card/,
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      scanVisibleDashboardReferences(
        env,
        limitedAccess,
        "team-a",
        target,
        controller.signal,
      ),
    ).rejects.toThrow("request_cancelled");
  });
  it("previews the maximum supported dashboard without writing any resources", async () => {
    const { env, database } = fixture();
    const before = database
      .prepare("SELECT count(*) AS count FROM dashboards")
      .get();
    const config = metricConfig(Array(48).fill("team-a"));
    config.layout.overrides["2"] = {
      order: ["card-47"],
      sizes: { "card-47": "fat" },
    };
    const result = await runDashboardResource(env, access, "save_resource", {
      subject: personal,
      action: "create",
      dryRun: true,
      data: { name: "Layout test", config },
    });
    expect(result).toMatchObject({
      valid: true,
      executed: false,
      preview: { cardCount: 48, dataExecution: "not_run" },
    });
    if (
      !("preview" in result) ||
      typeof result.preview !== "object" ||
      !result.preview
    )
      throw Error("missing preview");
    for (const layout of result.preview.layouts) {
      expect(layout.placements).toHaveLength(48);
      const occupied = new Set();
      for (const card of layout.placements) {
        expect(card.x + card.columns).toBeLessThanOrEqual(layout.columns);
        for (let y = card.y; y < card.y + card.rows; y++)
          for (let x = card.x; x < card.x + card.columns; x++) {
            const key = x + ":" + y;
            expect(occupied.has(key)).toBe(false);
            occupied.add(key);
          }
      }
    }
    expect(
      result.preview.layouts.find((x) => x.columns === 2)?.placements[0],
    ).toMatchObject({ cardId: "card-47", size: "fat" });
    expect(
      database.prepare("SELECT count(*) AS count FROM dashboards").get(),
    ).toEqual(before);
    expect(
      JSON.stringify({
        structuredContent: result,
        content: [{ type: "text", text: JSON.stringify(result) }],
      }).length,
    ).toBeLessThan(60000);
    config.layout.overrides["2"] = { sizes: { "card-0": "tall" } };
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: personal,
        action: "create",
        dryRun: true,
        data: { name: "Invalid layout", config },
      }),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([
        {
          path: [
            "data",
            "config",
            "layout",
            "overrides",
            "2",
            "sizes",
            "card-0",
          ],
          reason: "unsupported-card-size",
        },
      ]),
    });
  });
  it("requires the correct principal, resource subject and explicit detail selection", async () => {
    const { env } = fixture();
    const shared = await createTeamDashboard(env, "owner", "team");
    const read = { subject: team, id: shared.id, view: "definition" } as const;
    await expect(
      runDashboardResource(env, access, "get_resource", {}),
    ).rejects.toThrow("unsupported_subject");
    await expect(
      runDashboardResource(
        env,
        { ...access, scopes: [] },
        "get_resource",
        read,
      ),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(
        env,
        { ...access, resolveTeam: async () => null },
        "get_resource",
        read,
      ),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(env, { ...access, userId: undefined }, "discover", {
        subject: personal,
      }),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(
        env,
        { ...access, scopes: ["analysis:read"] },
        "save_resource",
        { subject: team, action: "create" },
      ),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(env, access, "get_resource", {
        ...read,
        cardId: "missing",
      }),
    ).rejects.toThrow("unavailable");
    await expect(
      runDashboardResource(env, access, "get_resource", {
        ...read,
        includeConfig: true,
        cardId: "missing",
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: personal,
        action: "create",
        data: { teamId: "team-a" },
      }),
    ).rejects.toThrow("invalid_input");
    const config = metricConfig(["team-a"]);
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: personal,
        action: "create",
        data: { name: "Test", config },
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: team,
        action: "create",
        dryRun: true,
        data: { name: "Test", config: metricConfig(["team-b"]) },
      }),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(
        env,
        {
          ...access,
          resolveTeam: async () => ({ scopes, siteIds: ["site-a1"] }),
        },
        "save_resource",
        {
          subject: personal,
          action: "create",
          dryRun: true,
          data: { name: "Test", config },
        },
      ),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: personal,
        action: "create",
        dryRun: true,
        data: { name: "Test", config },
      }),
    ).resolves.toMatchObject({
      valid: true,
      executed: false,
      preview: {
        configuration: "validated",
        dataExecution: "not_run",
        versionReserved: false,
        layouts: expect.arrayContaining([
          expect.objectContaining({ columns: 2 }),
          expect.objectContaining({ columns: 4 }),
          expect.objectContaining({ columns: 6 }),
        ]),
      },
    });
    await expect(
      runDashboardResource(
        env,
        { ...access, userId: "admin" },
        "save_resource",
        {
          subject: team,
          id: shared.id,
          action: "update",
          expectedVersion: "1",
          data: { name: "Not owner" },
        },
      ),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: team,
        id: shared.id,
        action: "update",
        expectedVersion: "1",
        data: { expectedRevision: 1 },
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: team,
        id: shared.id,
        action: "update",
        expectedVersion: "1",
        data: { config, cardEdits: [] },
      }),
    ).rejects.toThrow("invalid_input");
  });
  it("checks whole-team sources and advances discovery on a per-request budget", async () => {
    const { env, database } = fixture();
    const ids = Array.from({ length: 17 }, (_, i) => "budget-" + i);
    const insertTeam = database.prepare(
      "INSERT INTO teams(id,name,slug,owner_user_id) VALUES(?,?,?,'owner')",
    );
    for (const id of ids) insertTeam.run(id, id, id);
    const insertDashboard = database.prepare(
      "INSERT INTO dashboards(id,owner_user_id,visibility,name,config_json) VALUES(?,'owner','private',?,?)",
    );
    insertDashboard.run(
      "a-budget",
      "Budget A",
      JSON.stringify(metricConfig(ids.slice(0, 16))),
    );
    insertDashboard.run(
      "b-budget",
      "Budget B",
      JSON.stringify(metricConfig(ids.slice(16))),
    );
    insertDashboard.run(
      "c-budget",
      "Budget C",
      JSON.stringify(metricConfig(ids)),
    );
    const full = {
      ...access,
      resolveTeam: async (id: string) =>
        ids.includes(id) ? { scopes, siteIds: [] } : null,
    };
    const page = await runDashboardResource(env, full, "discover", {
      subject: personal,
      limit: 20,
    });
    expect(page).toMatchObject({
      items: [{ id: "a-budget" }],
      hasMore: true,
      cursor: "a-budget",
    });
    const next = await runDashboardResource(env, full, "discover", {
      subject: personal,
      cursor: "a-budget",
      limit: 1,
    });
    expect(next).toMatchObject({
      items: [{ id: "b-budget" }],
      hasMore: true,
      cursor: "b-budget",
    });
    await expect(
      runDashboardResource(env, full, "discover", {
        subject: personal,
        cursor: "b-budget",
      }),
    ).rejects.toThrow("query_too_expensive");
    await expect(
      runDashboardResource(env, full, "get_resource", {
        subject: personal,
        id: "c-budget",
        view: "definition",
      }),
    ).rejects.toThrow("query_too_expensive");
    await expect(
      runDashboardResource(
        env,
        { ...full, resolveTeam: async () => null },
        "get_resource",
        { subject: personal, id: "b-budget", view: "definition" },
      ),
    ).rejects.toThrow("unavailable");
    database
      .prepare("UPDATE dashboards SET config_version=999 WHERE id='b-budget'")
      .run();
    await expect(
      runDashboardResource(env, full, "get_resource", {
        subject: personal,
        id: "b-budget",
        view: "definition",
      }),
    ).rejects.toThrow("unavailable");
  });
  it("edits responsive layouts without leaving stale card references", async () => {
    const { env, database } = fixture();
    const config = metricConfig(["team-a", "team-a"]);
    config.layout.overrides = {
      "2": { order: ["card-1", "card-0"], sizes: { "card-0": "cube" } },
    };
    database
      .prepare(
        "INSERT INTO dashboards(id,owner_user_id,visibility,name,config_json) VALUES('layout','owner','private','Layout',?)",
      )
      .run(JSON.stringify(config));
    const base = {
      subject: personal,
      id: "layout",
      action: "update",
      expectedVersion: "1",
    } as const;
    await expect(
      runDashboardResource(env, access, "save_resource", {
        ...base,
        data: { cardEdits: [{ action: "remove", cardId: "missing" }] },
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        ...base,
        data: {
          cardEdits: [
            { action: "remove", cardId: "card-0" },
            { action: "remove", cardId: "card-0" },
          ],
        },
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        ...base,
        data: {
          cardEdits: [
            { action: "upsert", card: { ...config.cards[0], id: "new" } },
          ],
        },
      }),
    ).rejects.toThrow("invalid_input");
    const updated = await runDashboardResource(env, access, "save_resource", {
      ...base,
      data: {
        cardEdits: [
          { action: "remove", cardId: "card-0" },
          { action: "upsert", card: config.cards[1], size: "fat" },
        ],
      },
    });
    expect(updated).toMatchObject({ version: "2", data: { cardCount: 1 } });
    const detail = await runDashboardResource(env, access, "get_resource", {
      subject: personal,
      id: "layout",
      view: "definition",
      includeConfig: true,
    });
    expect(detail).toMatchObject({
      data: {
        config: {
          layout: {
            items: [{ cardId: "card-1", size: "fat" }],
            overrides: { "2": { order: ["card-1"], sizes: {} } },
          },
        },
      },
    });
  });
  it("maps failed database reads to safe REST errors and rejects lost revisions", async () => {
    const { env, database } = fixture();
    const dashboard = await createTeamDashboard(env, "owner", "team");
    const base = {
      subject: team,
      id: dashboard.id,
      expectedVersion: String(dashboard.revision),
    };
    database.exec(
      "CREATE TRIGGER ignore_dashboard_update BEFORE UPDATE ON dashboards BEGIN SELECT RAISE(IGNORE); END; CREATE TRIGGER ignore_dashboard_delete BEFORE DELETE ON dashboards BEGIN SELECT RAISE(IGNORE); END;",
    );
    await expect(
      runDashboardResource(env, access, "save_resource", {
        ...base,
        action: "update",
        data: { name: "Lost" },
      }),
    ).rejects.toThrow("conflict");
    await expect(
      runDashboardResource(env, access, "delete_resource", {
        ...base,
        confirmId: dashboard.id,
      }),
    ).rejects.toThrow("conflict");
    const key: ApiKeyPrincipal = {
      keyId: "key",
      teamId: "team-a",
      prefix: "prefix",
      name: "Key",
      scopes: ["analysis:read"],
      siteIds: ["site-a1"],
      status: "active",
    };
    const failEnv = {
      ...env,
      MAIN_SECRET: "test-secret",
      DB: {
        prepare() {
          throw Error("private database diagnostic");
        },
      } as unknown as D1Database,
    };
    for (const routeId of [
      "core.team.dashboards.list",
      "core.team.dashboards.get",
    ] as const) {
      const response = await dispatchApiV1CoreRoute({
        routeId,
        request: new Request("https://app.test/api/v1/team/dashboards"),
        env: failEnv,
        principal: key,
        dashboardId: dashboard.id,
      });
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).toContain("internal_error");
      expect(body).not.toContain("private database diagnostic");
    }
  });
  it("enforces REST query validation, signed pagination, and key-bound cursors", async () => {
    const { env: baseEnv } = fixture();
    const env = {
      ...baseEnv,
      MAIN_SECRET: "dashboard-cursor-test-secret",
    } as Env;
    await createTeamDashboard(env, "owner", "team");
    await createTeamDashboard(env, "member", "team");
    const key: ApiKeyPrincipal = {
      keyId: "key",
      teamId: "team-a",
      prefix: "prefix",
      name: "Key",
      scopes: ["analysis:read"],
      siteIds: ["site-a1"],
      status: "active",
    };
    const rest = (query: string, principal = key, id?: string) =>
      dispatchApiV1CoreRoute({
        routeId: id ? "core.team.dashboards.get" : "core.team.dashboards.list",
        request: new Request(
          "https://app.test/api/v1/team/dashboards" +
            (id ? "/" + id : "") +
            query,
        ),
        env,
        principal,
        dashboardId: id,
      });
    expect(
      (await rest("", { ...key, scopes: ["analytics:read"] })).status,
    ).toBe(403);
    expect((await rest("?limit=1&limit=2")).status).toBe(400);
    expect((await rest("?limit=0")).status).toBe(400);
    expect((await rest("?cursor=malformed")).status).toBe(400);
    expect(
      (await rest("?includeConfig=true&cardId=card", key, "missing")).status,
    ).toBe(400);
    const first = await rest("?limit=1");
    expect(first.status).toBe(200);
    const p = (await first.json()) as {
      data: { items: { id: string }[]; pagination: { nextCursor: string } };
    };
    expect(p.data.pagination.nextCursor).toBeTruthy();
    const q =
      "?limit=1&cursor=" + encodeURIComponent(p.data.pagination.nextCursor);
    expect((await rest(q, { ...key, keyId: "other" })).status).toBe(400);
    const second = await rest(q);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      data: {
        pagination: { hasMore: false, nextCursor: null },
        items: [{ id: expect.not.stringMatching(p.data.items[0].id) }],
      },
    });
  });
});

import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { demoOverviewConfig } from "@/lib/custom-dashboards/demo/store";
import { handleDashboards } from "@/lib/custom-dashboards/server/dashboards";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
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

// @vitest-environment node
import { describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { AgentValidationError } from "@/lib/agent/validation/issues";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  applyCardEdits,
  cardEdits,
} from "@/lib/custom-dashboards/server/resource-edits";
import {
  type DashboardAccess,
  runDashboardResource,
} from "@/lib/custom-dashboards/server/resource-service";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Env } from "@/lib/edge/types";

const names = (count: number) =>
  Array.from({ length: count }, (_, index) => "c" + index);

function card(id: string, presetId = "metric") {
  return {
    id,
    queries: [
      {
        id: "q",
        kind: "explore",
        source: { type: "site", siteId: "site-a" },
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
      presetId,
      presetVersion: 1,
      bindings: { value: [{ datasetId: "q", fieldId: "count" }] },
    },
  };
}

function board(ids: string[], overrides = {}): DashboardConfigV2 {
  return dashboardConfigV2Schema.parse({
    version: 2,
    defaults: {},
    layout: {
      baseColumns: 6,
      items: ids.map((cardId) => ({ cardId, size: "cube" })),
      overrides,
    },
    cards: ids.map((id) => card(id)),
  });
}

const apply = (config: DashboardConfigV2, edits: unknown[]) =>
  applyCardEdits(config, cardEdits.parse(edits), 2);
const order = (config: DashboardConfigV2) =>
  config.layout.items.map((item) => item.cardId);

function issueOf(run: () => unknown) {
  try {
    run();
  } catch (error) {
    if (error instanceof AgentValidationError) return error.issues[0];
    throw error;
  }
  throw new Error("Expected the edit to be refused");
}

describe("card edits", () => {
  it("moves a card to either end or next to another one", () => {
    const start = board(["a", "b", "c", "d"]);
    const move = (cardId: string, position: unknown) =>
      order(apply(start, [{ action: "move", cardId, position }]));
    expect(move("d", "start")).toEqual(["d", "a", "b", "c"]);
    expect(move("a", "end")).toEqual(["b", "c", "d", "a"]);
    expect(move("a", { after: "c" })).toEqual(["b", "c", "a", "d"]);
    expect(move("d", { before: "b" })).toEqual(["a", "d", "b", "c"]);
  });

  it("applies each edit to the result of the one before", () => {
    const next = apply(board(["a", "b"]), [
      { action: "upsert", card: card("new"), size: "cube", position: "start" },
      { action: "move", cardId: "b", position: { before: "new" } },
      { action: "remove", cardId: "a" },
    ]);
    expect(order(next)).toEqual(["b", "new"]);
    expect(next.cards.map(({ id }) => id).sort()).toEqual(["b", "new"]);
  });

  it("changes only the layout of the requested columns until it is reset", () => {
    const start = board(["a", "b"]);
    const own = apply(start, [
      { action: "move", cardId: "b", position: "start", columns: 2 },
      { action: "resize", cardId: "a", size: "fat", columns: 2 },
    ]);
    expect(own.layout.items).toEqual(start.layout.items);
    expect(own.layout.overrides[2]).toMatchObject({
      order: ["b", "a"],
      sizes: { a: "fat" },
    });
    const reset = apply(own, [{ action: "reset_layout", columns: 2 }]);
    expect(reset.layout.overrides[2]).toBeUndefined();
  });

  it("keeps the place and size of a card it replaces", () => {
    const next = apply(board(["a", "b"]), [
      { action: "upsert", card: { ...card("a"), title: "Views" } },
    ]);
    expect(order(next)).toEqual(["a", "b"]);
    expect(next.cards[0]).toMatchObject({ id: "a", title: "Views" });
  });

  it("names the edit and field it refuses", () => {
    const start = board(["a", "b"]);
    const refused = (...edits: unknown[]) => issueOf(() => apply(start, edits));
    const ok = { action: "move", cardId: "a", position: "end" };
    expect(refused(ok, { ...ok, cardId: "gone" })).toMatchObject({
      path: ["data", "cardEdits", 1, "cardId"],
      reason: "unknown-card",
    });
    expect(refused({ ...ok, position: { after: "gone" } })).toMatchObject({
      path: ["data", "cardEdits", 0, "position"],
      reason: "unknown-card",
    });
    expect(refused({ action: "upsert", card: card("new") })).toMatchObject({
      path: ["data", "cardEdits", 0, "size"],
      reason: "required",
    });
    expect(
      refused(
        { action: "upsert", card: card("a") },
        { action: "remove", cardId: "a" },
      ),
    ).toMatchObject({ reason: "duplicate-card" });
  });

  it("lists the sizes a card supports when it refuses one", () => {
    expect(
      issueOf(() =>
        apply(board(["a"]), [{ action: "resize", cardId: "a", size: "tall" }]),
      ),
    ).toEqual({
      path: ["data", "cardEdits", 0, "size"],
      reason: "unsupported-card-size",
      suggestion: "Use one of: cube, fat, bigCube.",
    });
  });
});

describe("partial dashboard updates", () => {
  const scopes = ["analytics:read", "analysis:read", "analysis:write"];
  const subject = { type: "team", id: "team" } as const;
  const target = { subject, id: "board" };

  function open(config: DashboardConfigV2) {
    const database = createMigratedDatabase();
    database.exec(
      "INSERT INTO users(id,email,username) VALUES ('owner','o@example.test','owner'),('other','p@example.test','other');" +
        "INSERT INTO teams(id,slug,name,owner_user_id) VALUES ('team','team','Team','owner');" +
        "INSERT INTO sites(id,team_id,name,domain) VALUES ('site-a','team','A','a.example.test');" +
        "INSERT OR IGNORE INTO site_identities(site_id) VALUES ('site-a');",
    );
    database
      .prepare(
        "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES('board','owner','team','team','Board',?,2,1)",
      )
      .run(JSON.stringify(config));
    const env = { DB: createSqliteD1Database(database) } as Env;
    const run = (
      tool: Parameters<typeof runDashboardResource>[2],
      input: object,
      userId = "owner",
    ) =>
      runDashboardResource(
        env,
        {
          kind: "oauth-user",
          grantId: "grant",
          userId,
          resource: "https://app.example.test/mcp",
          version: 1,
          scopes,
          permissionCeiling: scopes,
          protocolScopes: ["analytics:read"],
          accessMode: "all",
          authorizationModel: "dynamic",
          allowWholeTeam: true,
          resolveTeam: async () => ({ scopes, siteIds: ["site-a"] }),
        } as DashboardAccess,
        tool,
        { ...target, ...input } as Parameters<typeof runDashboardResource>[3],
      );
    const update = (data: object, version = "1", dryRun = false) =>
      run("save_resource", {
        action: "update",
        expectedVersion: version,
        dryRun,
        data,
      });
    const stored = () =>
      dashboardConfigV2Schema.parse(
        JSON.parse(
          String(
            database
              .prepare("SELECT config_json FROM dashboards WHERE id='board'")
              .get()?.config_json,
          ),
        ),
      );
    return { database, run, update, stored };
  }

  it("moves one of sixty cards to the front from a short preview", async () => {
    const { database, update, stored } = open(board(names(60)));
    try {
      const data = {
        cardEdits: [{ action: "move", cardId: "c59", position: "start" }],
      };
      const preview = (await update(data, "1", true)) as {
        preview: { layouts: unknown[]; cardsChanged: string[] };
      };
      expect(preview.preview.cardsChanged).toEqual([]);
      expect(preview.preview.layouts).toHaveLength(3);
      for (const layout of preview.preview.layouts)
        expect(layout).toMatchObject({
          placements: [{ cardId: "c59", x: 0, y: 0 }],
          placementsOmitted: 59,
        });
      expect(order(stored())[0]).toBe("c0");
      await expect(update(data)).resolves.toMatchObject({ version: "2" });
      expect(order(stored())).toEqual(["c59", ...names(59)]);
    } finally {
      database.close();
    }
  });

  it("changes only the given defaults, together with cards and the name", async () => {
    const start = board(["a", "b"]);
    const { database, update, stored } = open(
      dashboardConfigV2Schema.parse({
        ...start,
        defaults: { scopePreference: "session" },
      }),
    );
    try {
      const before = stored().defaults;
      const comparison = { mode: "previous" };
      await update({
        name: "Renamed",
        defaults: { comparison },
        cardEdits: [{ action: "move", cardId: "b", position: "start" }],
      });
      expect(stored().defaults).toEqual({ ...before, comparison });
      expect(order(stored())).toEqual(["b", "a"]);
      expect(
        database.prepare("SELECT name FROM dashboards WHERE id='board'").get()
          ?.name,
      ).toBe("Renamed");
      for (const data of [
        { defaults: {} },
        { defaults: { unknown: 1 } },
        { defaults: { comparison }, config: start },
      ])
        await expect(update(data, "2")).rejects.toThrow();
      expect(order(stored())).toEqual(["b", "a"]);
    } finally {
      database.close();
    }
  });

  it("gives the layout without the config only to someone who can edit", async () => {
    const config = board(["a"]);
    const { database, run } = open(config);
    try {
      await expect(
        run("get_resource", { view: "definition" }),
      ).resolves.toMatchObject({
        data: {
          canEdit: true,
          layout: config.layout,
          defaults: config.defaults,
        },
      });
      const viewer = (await run(
        "get_resource",
        { view: "definition" },
        "other",
      )) as {
        data: object;
      };
      expect(viewer.data).toMatchObject({ canEdit: false });
      expect(viewer.data).not.toHaveProperty("layout");
      expect(viewer.data).not.toHaveProperty("defaults");
    } finally {
      database.close();
    }
  });
});

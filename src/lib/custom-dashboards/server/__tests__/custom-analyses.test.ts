// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import {
  runCustomAnalysisResource,
  validateCustomAnalysisSaveConfig,
} from "@/lib/custom-dashboards/server/custom-analyses";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";

const owner = (id = "site-a") => ({
  site: { id, canManage: true, name: id, domain: "example.test" },
  identity: ["owner"],
});
const viewer = {
  site: { ...owner().site, canManage: false },
  identity: ["viewer"],
};
const empty = dashboardConfigV2Schema.parse({
  version: 2,
  defaults: {},
  layout: { baseColumns: 6, items: [] },
  cards: [],
});
let database: DatabaseSync;
let env: Parameters<typeof runCustomAnalysisResource>[0];

function run(
  input: Parameters<typeof runCustomAnalysisResource>[2],
  access = owner(),
) {
  return runCustomAnalysisResource(env, access, input);
}

async function create(name: string) {
  const result = await run({ action: "create", data: { name, config: empty } });
  if (!result.ok || !("version" in result.data))
    throw new Error("create failed");
  return result.data;
}

beforeEach(() => {
  database = createMigratedDatabase();
  env = {
    DB: createSqliteD1Database(database),
    MAIN_SECRET: "local-analysis-cursor-test",
  };
});
afterEach(() => database.close());

/** One event count of a project, narrowed by both of its filters. */
const counted = (siteId: string, operandFilterDsl = 'event.name eq "signup"') =>
  dashboardConfigV2Schema.parse({
    version: 2,
    defaults: {},
    layout: { baseColumns: 6, items: [{ cardId: "count", size: "cube" }] },
    cards: [
      {
        id: "count",
        queries: [
          {
            kind: "explore",
            id: "events",
            source: { type: "site", siteId },
            context: {
              filterMode: "independent",
              filterDsl: 'page.path eq "/pricing"',
              operandFilterDsl,
            },
            definition: {
              source: "event",
              grain: "event",
              eventTargets: ["custom:signup"],
              measures: [{ id: "count", operation: "count", entity: "event" }],
            },
          },
        ],
        transforms: [],
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: "events", fieldId: "count" }] },
        },
      },
    ],
  });

it("checks what an analysis reads before it is saved", async () => {
  const access = owner();
  await expect(
    validateCustomAnalysisSaveConfig(counted("site-a"), access),
  ).resolves.toMatchObject({ ok: true });
  await expect(
    validateCustomAnalysisSaveConfig(counted("site-b"), access),
  ).resolves.toMatchObject({
    ok: false,
    issues: [{ path: ["cards", 0, "queries", 0], code: "host_denied" }],
  });
  await expect(
    validateCustomAnalysisSaveConfig(counted("site-a"), {
      ...access,
      authorizeQuery: async () => null,
    }),
  ).resolves.toMatchObject({ ok: false });
  await expect(
    validateCustomAnalysisSaveConfig(counted("site-a"), {
      ...access,
      authorizeConfig: () => false,
    }),
  ).resolves.toEqual({
    ok: false,
    issues: [{ path: ["cards"], code: "host_denied" }],
  });
});

describe("project analysis resources over the migrated database", () => {
  it("keeps other kinds, projects, and archived snapshots outside the active resource", async () => {
    const first = await create("Original");
    database
      .prepare(
        "INSERT INTO analysis_definitions(id, site_id, kind, name) VALUES ('goal-a', 'site-a', 'goal', 'Goal'), ('old', 'site-a', 'event_analysis', 'Old')",
      )
      .run();
    await expect(
      run({ action: "read", id: first.id }, viewer),
    ).resolves.toMatchObject({
      ok: true,
      data: { configVersion: 2, canEdit: false },
    });
    await expect(
      run(
        {
          action: "update",
          id: first.id,
          version: first.version,
          data: { name: "Denied" },
        },
        viewer,
      ),
    ).resolves.toEqual({ ok: false, code: "forbidden" });
    for (const id of ["goal-a", "old"])
      await expect(run({ action: "read", id })).resolves.toEqual({
        ok: false,
        code: "not_found",
      });
    await expect(
      run({ action: "read", id: first.id }, owner("site-b")),
    ).resolves.toEqual({ ok: false, code: "not_found" });
    await expect(
      run({
        action: "copy",
        id: first.id,
        version: first.version,
        data: { name: "Independent" },
      }),
    ).resolves.toMatchObject({
      ok: true,
      data: { name: "Independent", config: empty },
    });
    await expect(
      run({ action: "archive", id: first.id, version: first.version }),
    ).resolves.toEqual({ ok: true, data: { id: first.id } });
    await expect(run({ action: "read", id: first.id })).resolves.toEqual({
      ok: false,
      code: "not_found",
    });
    await expect(run({ action: "list", data: {} })).resolves.toMatchObject({
      ok: true,
      data: { items: [{ name: "Independent" }] },
    });
  });

  it("allows only one racing writer when timestamps have identical precision", async () => {
    const analysis = await create("Original");
    const updates = await Promise.all(
      ["First", "Second"].map((name) =>
        run({
          action: "update",
          id: analysis.id,
          version: analysis.version,
          data: { name },
        }),
      ),
    );
    expect(updates.map((result) => result.ok)).toEqual([true, false]);
    expect(updates[1]).toEqual({ ok: false, code: "conflict" });
    await expect(
      run({ action: "archive", id: analysis.id, version: analysis.version }),
    ).resolves.toEqual({ ok: false, code: "conflict" });
    await expect(
      run({
        action: "update",
        id: analysis.id,
        data: { name: "Missing precondition" },
      }),
    ).resolves.toEqual({ ok: false, code: "version_required" });
  });

  it.each(["updated", "archived"] as const)(
    "rejects a copy when the source is %s during validation",
    async (change) => {
      const source = await create("Original");
      const access = {
        ...owner(),
        authorizeConfig() {
          database
            .prepare(
              change === "updated"
                ? "UPDATE analysis_definitions SET name = 'Updated' WHERE id = ?"
                : "UPDATE analysis_definitions SET archived_at = 1 WHERE id = ?",
            )
            .run(source.id);
          return true;
        },
      };
      await expect(
        run(
          {
            action: "copy",
            id: source.id,
            version: source.version,
            data: { name: "Stale copy" },
          },
          access,
        ),
      ).resolves.toEqual({ ok: false, code: "conflict" });
      expect(
        database
          .prepare("SELECT count(*) AS count FROM analysis_definitions")
          .get(),
      ).toMatchObject({ count: 1 });
    },
  );

  it("pages by name with a stable case-insensitive order and binds the cursor to the sort", async () => {
    for (const name of ["Zulu", "beta", "Alpha"]) await create(name);
    const result = await run({
      action: "list",
      data: { sort: "name", limit: 2 },
    });
    if (!result.ok || !("pagination" in result.data))
      throw new Error("list failed");
    expect(result.data.items.map((item) => item.name)).toEqual([
      "Alpha",
      "beta",
    ]);
    const cursor = result.data.pagination.nextCursor;
    expect(cursor).toBeTruthy();
    await expect(
      run({ action: "list", data: { sort: "name", cursor } }),
    ).resolves.toMatchObject({ ok: true, data: { items: [{ name: "Zulu" }] } });
    await expect(
      run({ action: "list", data: { sort: "recent", cursor } }),
    ).resolves.toEqual({ ok: false, code: "invalid_cursor" });
  });

  it("binds keyset cursors to the project, search and caller and escapes literal search", async () => {
    await create("Release % One");
    await create("Release % Two");
    await create("Release Other");
    const result = await run({
      action: "list",
      data: { search: "release %", limit: 1 },
    });
    if (!result.ok || !("pagination" in result.data))
      throw new Error("list failed");
    const { nextCursor: cursor } = result.data.pagination;
    expect(cursor).toBeTruthy();
    const next = await run({
      action: "list",
      data: { search: "release %", limit: 1, cursor },
    });
    expect(next).toMatchObject({
      ok: true,
      data: {
        items: [
          expect.objectContaining({ name: expect.stringContaining("%") }),
        ],
        pagination: { hasMore: false },
      },
    });
    const data = { search: "release %", cursor };
    await expect(run({ action: "list", data }, viewer)).resolves.toEqual({
      ok: false,
      code: "invalid_cursor",
    });
    await expect(
      run({ action: "list", data }, owner("site-b")),
    ).resolves.toEqual({ ok: false, code: "invalid_cursor" });
    await expect(
      run({ action: "list", data: { ...data, search: "Release" } }),
    ).resolves.toEqual({ ok: false, code: "invalid_cursor" });
  });
});

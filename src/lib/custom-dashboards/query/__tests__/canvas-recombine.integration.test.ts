// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  type CanvasTransform,
  canvasTransformSchema,
  executeCanvasTransforms,
} from "@/lib/analytics/canvas-transforms";
import type { DatasetTable } from "@/lib/analytics/dataset";
import { SiteExploreQueryDtoSchema } from "@/lib/api-v1/contract/dto/explore";
import { adaptExploreDatasets } from "@/lib/custom-dashboards/query/canvas-explore-dataset";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createD1TeamQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-team-runtime";
import {
  createQueryTime,
  prepareScopedQuery,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import type { ExploreQuery } from "@/lib/edge/analytics/contract/operations/explore";
import type { Env } from "@/lib/edge/types";

const day = 86_400_000;
const hour = 3_600_000;
const from = Date.parse("2026-10-05T00:00:00Z");
const to = from + 3 * day;
const time = createQueryTime(from, to, "UTC", to + day);
const sites = ["site-1", "site-2", "site-3"];

let seed = 7;
const random = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return Math.floor((seed / 2 ** 31) * n);
};
/** Very uneven groups with unknown and negative values, so that averaging
 * averages, counting unknown rows or dropping a one-value group is wrong. */
const facts = Array.from({ length: 700 }, (_, i) => {
  const site = [1, 1, 1, 1, 1, 1, 2, 2, 3][random(9)]!;
  const page = [0, 0, 0, 0, 1, 1, 2][random(7)]!;
  return {
    id: `v${i}`,
    site,
    page: `/p${page}`,
    // Session IDs repeat across sites.
    session: `s${random(200)}`,
    at: from + random(72) * hour,
    duration: random(3) ? random(9000) * (page + 1) : null,
    score: random(4) ? random(2000) - 700 * page : null,
  };
});

describe("combining group statistics equals asking the database directly", () => {
  const db = createMigratedDatabase();
  const env = {
    DB: createSqliteD1Database(db),
    MAIN_SECRET: "vitest-recombine-fixture-not-a-real-secret",
  } as Env;

  beforeAll(() => {
    db.exec(`
      INSERT INTO users(id,email,username,system_role)
        VALUES ('owner','owner@example.test','owner','user');
      INSERT INTO teams(id,name,slug,owner_user_id)
        VALUES ('team','Team','team','owner');`);
    for (const [index, id] of sites.entries()) {
      const pk = index + 1;
      db.prepare(
        "INSERT INTO sites(id,team_id,name,domain,created_at) VALUES (?,'team',?,?,1)",
      ).run(id, id, id + ".test");
      db.prepare(
        "INSERT INTO site_identities(site_pk,site_id) VALUES (?,?)",
      ).run(pk, id);
      db.prepare(
        "INSERT INTO event_names(id,site_pk,name) VALUES (?,?,'play'), (?,?,'other')",
      ).run(pk, pk, pk + 10, pk);
    }
    for (const f of facts) {
      db.prepare(
        `INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,
          status,started_at,last_activity_at,pathname,hostname,duration_ms)
          VALUES (?,?,?,?,'v','complete',?,?,?,'fixture.test',?)`,
      ).run(
        f.site,
        `site-${f.site}`,
        f.id,
        f.session,
        f.at,
        f.at,
        f.page,
        f.duration,
      );
      const properties = JSON.stringify(
        f.score === null ? {} : { score: f.score },
      );
      db.prepare(
        `INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,
          received_at,source,visit_id,properties_json,node_count,payload_bytes)
          VALUES (?,?,?,?,?,'browser',?,?,1,?)`,
      ).run(
        f.site,
        "e" + f.id,
        f.site,
        f.at,
        f.at,
        f.id,
        properties,
        properties.length,
      );
      // A second event with a property of the same name, on another scale.
      const other = JSON.stringify({ score: 100_000 + f.at / hour });
      db.prepare(
        `INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,
          received_at,source,visit_id,properties_json,node_count,payload_bytes)
          VALUES (?,?,?,?,?,'browser',?,?,1,?)`,
      ).run(
        f.site,
        "o" + f.id,
        f.site + 10,
        f.at,
        f.at,
        f.id,
        other,
        other.length,
      );
    }
  });
  afterAll(() => db.close());

  const read = async (definition: object, id = "q"): Promise<DatasetTable> => {
    const input = SiteExploreQueryDtoSchema.parse({
      timeRange: {
        kind: "absolute",
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        timeZone: "UTC",
      },
      dimensions: [],
      measures: [],
      ...definition,
    });
    const page = async (cursor?: string) => {
      const result = await createD1TeamQueryRuntime({ env }).execute(
        "explore",
        prepareScopedQuery("explore", {
          ...input,
          timeRange: undefined,
          context: teamQueryContext("team", "private-dashboard", sites),
          time,
          authorizationFingerprint: "fixture-team-access",
          page: { limit: 100, ...(cursor ? { cursor } : {}) },
        } as unknown as ExploreQuery),
      );
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      return result;
    };
    const first = await page();
    let data = first.data;
    while (data.pagination.nextCursor) {
      const next = (await page(data.pagination.nextCursor)).data;
      data = { ...next, rows: [...data.rows, ...next.rows] };
    }
    return adaptExploreDatasets(id, input, data, first.meta, true).current;
  };
  const group = (measures: readonly object[], keys: readonly string[] = []) =>
    canvasTransformSchema.parse({
      id: "g",
      kind: "group",
      inputs: ["q"],
      params: { keys, measures },
    });
  const combine = (table: DatasetTable, step: CanvasTransform) => {
    const result = executeCanvasTransforms([table], [step]);
    if (!result.ok) throw new Error(JSON.stringify(result.issue));
    return numbers(result.datasets.get("g") as DatasetTable);
  };
  /** Rows by their dimension values, with every figure as a number. */
  const numbers = (table: DatasetTable) =>
    Object.fromEntries(
      table.rows.map((row) => [
        JSON.stringify(
          table.columns.flatMap(({ id, role }) => {
            const value = row.values[id];
            return role === "dimension" && value?.kind === "value"
              ? [value.value]
              : [];
          }),
        ),
        Object.fromEntries(
          table.columns.flatMap(({ id, role }) => {
            const value = row.values[id];
            return role === "measure"
              ? [[id, value?.kind === "value" ? Number(value.value) : null]]
              : [];
          }),
        ),
      ]),
    );
  const dim = (kind: string, field: string) => ({
    id: field,
    field: { kind, field },
  });

  it("recovers an average from its sum and count of known values", async () => {
    const field = { kind: "visit", field: "durationMs" };
    const parts = [
      { id: "sum", operation: "sum", field },
      { id: "known", operation: "count_present", field },
      { id: "mean", operation: "avg", field },
      { id: "views", operation: "metric", metric: "views" },
    ];
    const definition = { source: "visit", grain: "visit", measures: parts };
    const fine = await read({
      ...definition,
      dimensions: [dim("visit", "site"), dim("visit", "pathname")],
    });
    expect(fine.rows).toHaveLength(9);
    const direct = numbers(
      await read({ ...definition, dimensions: [dim("visit", "pathname")] }),
    );
    const recombined = combine(
      fine,
      group(
        [
          {
            as: "mean",
            fieldId: "sum",
            denominatorFieldId: "known",
            operator: "ratioOfSums",
          },
          {
            as: "coverage",
            fieldId: "known",
            denominatorFieldId: "views",
            operator: "ratioOfSums",
          },
        ],
        ["pathname"],
      ),
    );
    // Averaging site averages directly is rejected as unsupported_shape.
    expect(
      executeCanvasTransforms(
        [fine],
        [
          group(
            [{ as: "naive", fieldId: "mean", operator: "avg" }],
            ["pathname"],
          ),
        ],
      ),
    ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
    for (const [key, row] of Object.entries(direct)) {
      const own = facts.filter(({ page }) => JSON.stringify([page]) === key);
      const known = own.flatMap(({ duration }) =>
        duration === null ? [] : [duration],
      );
      expect(row).toEqual({
        sum: known.reduce((a, b) => a + b, 0),
        known: known.length,
        mean: known.reduce((a, b) => a + b, 0) / known.length,
        views: own.length,
      });
      expect(recombined[key]!.mean).toBe(row.mean);
      expect(recombined[key]!.coverage).toBe(known.length / own.length);
    }
  });

  it("recovers a Session bounce rate from bounces and sessions", async () => {
    const measures = ["sessions", "bounces", "bounceRate"].map((metric) => ({
      id: metric,
      operation: "metric",
      metric,
    }));
    const definition = { source: "session", grain: "session", measures };
    const fine = await read({
      ...definition,
      dimensions: [dim("session", "site"), dim("session", "entryPage")],
    });
    const direct = numbers(await read(definition));
    expect(
      combine(
        fine,
        group([
          {
            as: "rate",
            fieldId: "bounces",
            denominatorFieldId: "sessions",
            operator: "ratioOfSums",
          },
        ]),
      ),
    ).toEqual({ "[]": { rate: direct["[]"]!.bounceRate } });
    // Sessions of Visit rows overlap between pages, so they are no
    // denominator and the same summary is refused.
    const visits = await read({
      source: "visit",
      grain: "visit",
      dimensions: [dim("visit", "pathname")],
      measures,
    });
    expect(
      executeCanvasTransforms(
        [visits],
        [
          group([
            {
              as: "rate",
              fieldId: "bounces",
              denominatorFieldId: "sessions",
              operator: "ratioOfSums",
            },
          ]),
        ],
      ),
    ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
  });

  it.each([
    "variance_population",
    "variance_sample",
    "stddev_population",
    "stddev_sample",
  ])("recovers %s of an event property", async (operation) => {
    const field = { kind: "property", path: "/score", valueType: "number" };
    const definition = {
      source: "event",
      grain: "event",
      eventTargets: ["play"],
      measures: [
        { id: "mean", operation: "avg", field },
        { id: "known", operation: "count_present", field },
      ],
      statistics: [{ id: "spread", operation, field }],
    };
    const fine = await read({
      ...definition,
      dimensions: [
        dim("visit", "pathname"),
        { id: "at", field: { kind: "event", field: "occurredAt" } },
      ],
      interval: "day",
    });
    const pooled = {
      as: "spread",
      fieldId: "spread",
      meanFieldId: "mean",
      weightFieldId: "known",
      operator: "pooledVariance",
    };
    const direct = await read(definition);
    const all = facts.flatMap(({ score }) => (score === null ? [] : [score]));
    const mean = all.reduce((a, b) => a + b, 0) / all.length;
    const variance =
      all.reduce((sum, x) => sum + (x - mean) ** 2, 0) /
      (all.length - (operation.endsWith("sample") ? 1 : 0));
    const expected = operation.startsWith("stddev")
      ? Math.sqrt(variance)
      : variance;
    expect(numbers(direct)["[]"]!.spread! / expected).toBeCloseTo(1, 10);
    expect(
      combine(fine, group([pooled]))["[]"]!.spread! / expected,
    ).toBeCloseTo(1, 10);
    // The count of all rows is not the count behind the average.
    const other = await read({
      ...definition,
      measures: [
        definition.measures[0],
        { id: "known", operation: "count", entity: "event" },
      ],
    });
    expect(executeCanvasTransforms([other], [group([pooled])])).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape" },
    });
  });

  it("does not pool a spread with the average of another event", async () => {
    const field = { kind: "property", path: "/score", valueType: "number" };
    const definition = (event: string) => ({
      source: "event",
      grain: "event",
      eventTargets: [event],
      measures: [
        { id: "mean", operation: "avg", field },
        { id: "known", operation: "count_present", field },
      ],
      statistics: [{ id: "spread", operation: "variance_population", field }],
    });
    const dimensions = [dim("visit", "pathname")];
    const tables = [
      await read({ ...definition("play"), dimensions }, "play"),
      await read({ ...definition("other"), dimensions }, "other"),
    ];
    const run = (spread: string, mean: string, known: string) =>
      executeCanvasTransforms(tables, [
        canvasTransformSchema.parse({
          id: "both",
          kind: "align",
          inputs: ["play", "other"],
          params: {
            mode: "inner",
            keys: [{ left: "pathname", right: "pathname" }],
            matchAbsent: "never",
            broadcast: "none",
            rightFields: ["mean", "known", "spread"].map((fieldId) => ({
              fieldId,
              as: "other_" + fieldId,
            })),
          },
        }),
        canvasTransformSchema.parse({
          id: "g",
          kind: "group",
          inputs: ["both"],
          params: {
            keys: [],
            measures: [
              {
                as: "spread",
                fieldId: spread,
                meanFieldId: mean,
                weightFieldId: known,
                operator: "pooledVariance",
              },
            ],
          },
        }),
      ]);
    for (const [prefix, event] of [
      ["", "play"],
      ["other_", "other"],
    ] as const) {
      const direct = numbers(await read(definition(event)))["[]"]!.spread!;
      const result = run(prefix + "spread", prefix + "mean", prefix + "known");
      if (!result.ok) throw new Error(JSON.stringify(result.issue));
      const pooled = numbers(result.datasets.get("g") as DatasetTable);
      expect(pooled["[]"]!.spread! / direct).toBeCloseTo(1, 10);
    }
    for (const [spread, mean, known] of [
      ["spread", "other_mean", "known"],
      ["spread", "mean", "other_known"],
      ["other_spread", "mean", "other_known"],
    ] as const)
      expect(run(spread, mean, known)).toMatchObject({
        ok: false,
        issue: { code: "unsupported_shape" },
      });
  });

  it("shows the total beside every site without adding it up per site", async () => {
    const definition = {
      source: "visit",
      grain: "visit",
      measures: [{ id: "views", operation: "metric", metric: "views" }],
    };
    const tables = [
      await read(
        { ...definition, dimensions: [dim("visit", "site")] },
        "sites",
      ),
      await read(definition, "total"),
    ];
    const beside = canvasTransformSchema.parse({
      id: "beside",
      kind: "align",
      inputs: ["sites", "total"],
      params: {
        mode: "inner",
        keys: [],
        matchAbsent: "never",
        broadcast: "right",
        rightFields: [{ fieldId: "views", as: "all" }],
      },
    });
    const sum = (fieldId: string) =>
      executeCanvasTransforms(tables, [
        beside,
        canvasTransformSchema.parse({
          id: "g",
          kind: "group",
          inputs: ["beside"],
          params: {
            keys: [],
            measures: [{ as: "sum", fieldId, operator: "sum" }],
          },
        }),
      ]);
    const views = sum("views");
    if (!views.ok) throw new Error(JSON.stringify(views.issue));
    expect(numbers(views.datasets.get("g") as DatasetTable)).toEqual({
      "[]": { sum: facts.length },
    });
    const rows = views.datasets.get("beside") as DatasetTable;
    expect(rows.rows.map(({ values }) => values.all)).toEqual(
      sites.map(() => ({ kind: "value", value: facts.length })),
    );
    expect(sum("all")).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape" },
    });
  });

  it("does not count visits again when one measure is unpivoted twice", async () => {
    const sites = await read(
      {
        source: "visit",
        grain: "visit",
        dimensions: [dim("visit", "site")],
        measures: [{ id: "views", operation: "metric", metric: "views" }],
      },
      "sites",
    );
    const siteField = sites.columns.find(
      ({ role }) => role === "dimension",
    )!.id;
    const total = (...names: string[]) =>
      executeCanvasTransforms(
        [sites],
        [
          canvasTransformSchema.parse({
            id: "named",
            kind: "project",
            inputs: ["sites"],
            params: {
              fields: [
                { fieldId: siteField, as: "site" },
                ...names.map((as) => ({ fieldId: "views", as })),
              ],
            },
          }),
          canvasTransformSchema.parse({
            id: "long",
            kind: "unpivot",
            inputs: ["named"],
            params: {
              keyFields: ["site"],
              fields: names,
              nameField: "name",
              valueField: "value",
            },
          }),
          canvasTransformSchema.parse({
            id: "g",
            kind: "group",
            inputs: ["long"],
            params: {
              keys: [],
              measures: [{ as: "sum", fieldId: "value", operator: "sum" }],
            },
          }),
        ],
      );
    expect(total("a", "b")).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape" },
    });
    const once = total("a");
    if (!once.ok) throw new Error(JSON.stringify(once.issue));
    expect(numbers(once.datasets.get("g") as DatasetTable)).toEqual({
      "[]": { sum: facts.length },
    });
  });

  it("combines hours into the days the database would group", async () => {
    const field = { kind: "visit", field: "durationMs" };
    const definition = {
      source: "visit",
      grain: "visit",
      measures: [
        { id: "views", operation: "metric", metric: "views" },
        { id: "sum", operation: "sum", field },
        { id: "known", operation: "count_present", field },
        { id: "mean", operation: "avg", field },
      ],
      dimensions: [
        dim("visit", "site"),
        { id: "at", field: { kind: "visit", field: "visitedAt" } },
      ],
    };
    const hours = await read({ ...definition, interval: "hour" });
    const total = (id: string) => ({ as: id, fieldId: id, operator: "sum" });
    const days = canvasTransformSchema.parse({
      id: "g",
      kind: "group",
      inputs: ["q"],
      params: {
        keys: ["site", "at"],
        time: { fieldId: "at", interval: "day" },
        measures: [
          total("views"),
          total("sum"),
          total("known"),
          {
            as: "mean",
            fieldId: "sum",
            denominatorFieldId: "known",
            operator: "ratioOfSums",
          },
        ],
      },
    });
    const direct = numbers(await read({ ...definition, interval: "day" }));
    expect(Object.keys(direct)).toHaveLength(9);
    expect(combine(hours, days)).toEqual(direct);
  });

  it("fills the hours without facts, and only those", async () => {
    // Site 3 alone is sparse enough to have empty hours.
    const definition = {
      source: "visit",
      grain: "visit",
      measures: [{ id: "views", operation: "metric", metric: "views" }],
      dimensions: [
        dim("visit", "site"),
        { id: "at", field: { kind: "visit", field: "visitedAt" } },
      ],
      interval: "hour",
    };
    const hours = await read(definition);
    const result = executeCanvasTransforms(
      [hours],
      [
        canvasTransformSchema.parse({
          id: "filled",
          kind: "gapFill",
          inputs: ["q"],
          params: { timeField: "at", missing: "empty" },
        }),
      ],
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issue));
    const filled = result.datasets.get("filled") as DatasetTable;
    expect(filled.rows).toHaveLength(3 * 72);
    expect(filled.rows.length).toBeGreaterThan(hours.rows.length);
    for (const row of filled.rows) {
      const { site, at, views } = row.values;
      if (site?.kind !== "value" || at?.kind !== "value")
        throw new Error("Missing key");
      expect(views).toEqual({
        kind: "value",
        value: facts.filter(
          (f) => `site-${f.site}` === site.value && f.at === at.value,
        ).length,
      });
    }
  });

  it("sums a histogram by its shared bins, and refuses other statistics", async () => {
    const field = { kind: "session", field: "views" };
    const statistics = [
      { id: "depth", operation: "histogram", field, edges: [1, 2, 3, 5, 20] },
    ];
    const definition = { source: "session", grain: "session", statistics };
    const fine = await read({
      ...definition,
      dimensions: [dim("session", "site")],
    });
    const result = executeCanvasTransforms(
      [fine],
      [
        group(
          [{ as: "count", fieldId: "depth_frequency", operator: "sum" }],
          ["depth_bin"],
        ),
      ],
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issue));
    const combined = result.datasets.get("g") as DatasetTable;
    const direct = await read(definition);
    expect(combined.rows.map(({ values }) => values)).toEqual(
      direct.rows.map(({ values }) => ({
        depth_bin: values.depth_bin,
        count: values.depth_frequency,
      })),
    );
    const median = await read({
      ...definition,
      dimensions: [dim("session", "site")],
      statistics: [{ id: "depth", operation: "median", field }],
    });
    for (const measure of [
      { as: "x", fieldId: "depth", operator: "sum" },
      {
        as: "x",
        fieldId: "depth",
        denominatorFieldId: "depth",
        operator: "ratioOfSums",
      },
    ])
      expect(
        executeCanvasTransforms([median], [group([measure])]),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
  });
});

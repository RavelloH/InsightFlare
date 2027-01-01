// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  canvasCardReadIdentity,
  canvasSavedCardBatchRequest,
} from "@/lib/custom-dashboards/contract/canvas-http";
import {
  type DashboardCardV2,
  dashboardConfigV2Schema,
  migrateDashboardConfigV1,
} from "@/lib/custom-dashboards/contract/config-v2";
import { DATA_DEFINITIONS } from "@/lib/custom-dashboards/contract/definitions";
import { CANVAS_POOL_PROOF_DASHBOARD_ID } from "@/lib/custom-dashboards/demo/canvas-showcases";
import { demoShowcaseDashboards } from "@/lib/custom-dashboards/demo/showcase";
import { legacyDashboards } from "@/lib/custom-dashboards/presets/__tests__/answers";
import { CARD_PRESETS } from "@/lib/custom-dashboards/presets/cards";
import { instantiateCardPreset } from "@/lib/custom-dashboards/presets/instantiate";
import { readCanvasCardBatch } from "@/lib/custom-dashboards/server/canvas-card-batch";
import {
  type CanvasCardRead,
  readCanvasCardData,
} from "@/lib/custom-dashboards/server/card-data";
import { generateDemoRetention } from "@/lib/demo/analytics/retention";
import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";
import { generateDemoAttributionReport } from "@/lib/demo/realtime/attribution";
import { DEMO_CANVAS_EVENT_SITE_ID } from "@/lib/demo/realtime/canvas-events";
import { siteGoals } from "@/lib/demo/realtime/goals";
import { generateDemoRevenueReport } from "@/lib/demo/realtime/revenue";
import { generateDemoSessionPaths } from "@/lib/demo/realtime/session-paths";

import { executeDemoBrowserQuery } from "./browser-query";
import { readDemoCanvasCardData } from "./canvas-card-data";

const nowMs = Date.parse("2026-12-16T16:00:00Z");
const timeRange = {
  kind: "absolute",
  from: "2026-12-14T00:00:00Z",
  to: "2026-12-16T00:00:00Z",
  timeZone: "UTC",
};

it("reads Revenue, Attribution and Paths presets in the isolated Demo project preview", async () => {
  const siteId = "demo-site-002";
  const goal = siteGoals(siteId)[0]!.id;
  const source = { type: "site" as const, siteId };
  const ids = ["revenue-net", "attributed-channels", "session-paths"];
  const items = ids.map((id) => {
    const preset = CARD_PRESETS.find((item) => item.id === id)!;
    const values = {
      source,
      ...(id === "revenue-net" ? { currency: "USD" } : {}),
      ...(id === "attributed-channels" ? { goal } : {}),
    };
    const built = instantiateCardPreset(preset, values, {
      title: id,
      cardId: id,
    });
    if (!built.ok) throw new Error(JSON.stringify(built.issues));
    return built;
  });
  const config = dashboardConfigV2Schema.parse({
    version: 2,
    layout: {
      baseColumns: 6,
      items: items.map(({ card, size }) => ({ cardId: card.id, size })),
    },
    cards: items.map(({ card }) => card),
    defaults: { comparison: { mode: "off" } },
  });
  const endpoint = "/api/private/custom-analyses/preview?siteId=";
  const query = ids.map((id) => "&cardId=" + id).join("");
  const preview = await executeDemoBrowserQuery(
    endpoint + siteId + query,
    "POST",
    { config, timeRange },
  );
  expect(preview.status).toBe(200);
  const { cards } = preview.payload as {
    cards: { cardId: string; data: CanvasCardRead }[];
  };
  expect(cards.map(({ cardId }) => cardId)).toEqual(ids);
  expect(cards.map(({ data }) => [data.status, data.demoSampled])).toEqual([
    ["ok", true],
    ["ok", true],
    ["partial", true],
  ]);
  const [revenue, attribution, paths] = cards.map(
    ({ data }) => data.datasets[0]!,
  );
  const params = {
    from: Date.parse(timeRange.from),
    to: Date.parse(timeRange.to),
    timeZone: "UTC",
  };
  const amount = generateDemoRevenueReport(siteId, {
    ...params,
    currency: "USD",
  });
  const credits = generateDemoAttributionReport(siteId, {
    ...params,
    conversion: "goal:" + goal,
    limit: 20,
  });
  const journeys = generateDemoSessionPaths(siteId, { ...params, limit: 20 });
  if (!("data" in amount) || !("data" in credits) || !("data" in journeys))
    throw new Error("Demo report fixture unavailable");
  const net = amount.data.currencies.find(
    ({ currency }) => currency === "USD",
  )?.netMinor;
  expect(net).toBeDefined();
  expect(revenue?.rows[0]?.values.value).toMatchObject({ value: net });
  expect(attribution?.rows.length).toBeGreaterThan(0);
  const conversions = (attribution?.rows ?? []).map(
    ({ values }) => values.value,
  );
  expect(
    conversions.reduce(
      (total, cell) =>
        total + (cell?.kind === "value" ? Number(cell.value) : 0),
      0,
    ),
  ).toBeCloseTo(credits.data.groups[0]!.conversions);
  expect(journeys.data.sessions).toBeGreaterThan(0);
  expect(paths?.rows.map(({ values }) => values.value)).toEqual([
    ...journeys.data.paths.map(({ sessions }) => ({
      kind: "value",
      value: sessions,
    })),
    ...(journeys.data.other
      ? [{ kind: "value", value: journeys.data.other.sessions }]
      : []),
  ]);
  expect(
    (
      await executeDemoBrowserQuery(
        endpoint + "demo-site-001" + query,
        "POST",
        { config, timeRange },
      )
    ).status,
  ).toBe(400);
});

describe("Demo preset data", () => {
  const dashboards = demoShowcaseDashboards();
  const read = (preset: string, suffix: string, window = timeRange) => {
    const { config } = dashboards.find(({ id }) => id.endsWith(suffix))!;
    const card = config.cards.find(({ id }) => id.startsWith(preset + "-"))!;
    return readDemoCanvasCardData({ config, card, nowMs, timeRange: window });
  };

  it("refreshes the data when a weekly line becomes a calendar, but not for title edits", () => {
    const { config } = dashboards.find(({ id }) => id.endsWith("d012"))!;
    const calendar = config.cards.find(({ id }) =>
      id.startsWith("activity-calendar-"),
    )!;
    const identity = canvasCardReadIdentity(calendar);
    expect(canvasCardReadIdentity({ ...calendar, title: "Activity" })).toBe(
      identity,
    );
    const visual = calendar.visualization;
    if (visual.mode !== "preset") throw new Error("Expected calendar preset");
    expect(
      canvasCardReadIdentity({
        ...calendar,
        visualization: {
          ...visual,
          presetId: "line",
          bindings: {
            time: visual.bindings.date!,
            value: visual.bindings.value!,
          },
        },
      }),
    ).not.toBe(identity);
  });

  it.each(["site", "team"] as const)(
    "keeps a daily %s calendar when the dashboard groups by week",
    async (source) => {
      const { config } = dashboards.find(({ id }) => id.endsWith("d012"))!;
      const calendar = config.cards.find(({ id }) =>
        id.startsWith("activity-calendar-"),
      )!;
      const card =
        source === "site"
          ? calendar
          : {
              ...calendar,
              queries: calendar.queries.map((query) => ({
                ...query,
                source: { type: "team" as const, teamId: "demo-team-001" },
              })),
            };
      const result = await readDemoCanvasCardData({
        config,
        card,
        nowMs,
        timeRange,
        interval: "week",
      });
      expect(result.status).toBe("ok");
      expect(result.datasets[0]!.metadata.grain).toBe("day");
      expect(result.datasets[0]!.rows.length).toBeGreaterThan(1);
      expect(result.demoSampled).toBeUndefined();
    },
  );

  it.each(["site", "team"] as const)(
    "retains sampling for both cards sharing a %s Explore read",
    async (source) => {
      const { config } = dashboards.find(({ id }) => id.endsWith("d008"))!;
      const campaign = config.cards.find(({ id }) =>
        id.startsWith("campaigns-"),
      )!;
      const first =
        source === "site"
          ? campaign
          : {
              ...campaign,
              queries: campaign.queries.map((query) => ({
                ...query,
                source: { type: "team" as const, teamId: "demo-team-001" },
              })),
            };
      const cards = [first, { ...first, id: "copy" }];
      // Keep the entire team within the Demo visit budget.
      const window = { ...timeRange, from: "2026-12-15T21:00:00Z" };
      let executions = 0;
      const batch = await readCanvasCardBatch(
        { cards },
        cards.map((card) => card.id),
        (card, scheduler) =>
          readDemoCanvasCardData({
            config,
            card,
            nowMs,
            timeRange: window,
            scheduler,
          }),
        { onExecute: () => executions++ },
      );
      expect(executions).toBe(1);
      for (const item of batch)
        expect(item).toMatchObject({
          data: { status: "ok", demoSampled: true },
        });
    },
  );

  it("uses the scoreboard's site volumes for each day's team trend", async () => {
    const [trend, scoreboard] = await Promise.all([
      read("site-trend", "d002"),
      read("site-scoreboard", "d002"),
    ]);
    expect(trend.status).toBe("ok");
    expect(trend.demoSampled).toBeUndefined();
    const rows = trend.datasets[0]!.rows;
    const totals = new Map<string, number>();
    for (const { values } of rows) {
      const { series, value } = values;
      if (series?.kind !== "value" || value?.kind !== "value")
        throw new Error("Missing traffic");
      const site = String(series.value);
      totals.set(site, (totals.get(site) ?? 0) + Number(value.value));
    }
    expect(totals.size).toBeGreaterThan(1);
    expect(rows.length).toBe(totals.size * 2);
    const sites = scoreboard.datasets[0]!.rows;
    expect(sites.length).toBeGreaterThan(0);
    for (const { values } of sites) {
      const { category, views } = values;
      if (category?.kind !== "value" || views?.kind !== "value")
        throw new Error("Missing scoreboard row");
      // Counts round independently at each day boundary.
      expect(
        Math.abs(totals.get(String(category.value))! - Number(views.value)),
      ).toBeLessThanOrEqual(1);
    }
  });

  it("can rank the newsroom's most viewed pages over a month", async () => {
    const trend = await read("page-trend", "d007", {
      ...timeRange,
      from: "2026-11-16T00:00:00Z",
    });
    expect(trend.queries).toMatchObject([{ status: "ok" }]);
    expect(trend.transformIssues).toEqual([]);
    expect(trend.datasets.at(-1)!.rows.length).toBeGreaterThan(5);
  });

  it("marks sampled reports and excludes visits with no campaign from the ranking", async () => {
    const result = await read("campaigns", "d008");
    expect(result.status).toBe("ok");
    expect(result.demoSampled).toBe(true);
    const rows = result.datasets.at(-1)!.rows;
    expect(rows.length).toBeGreaterThan(0);
    for (const { values } of rows)
      expect(values.category).toMatchObject({
        kind: "value",
        value: expect.stringMatching(/\S/),
      });
  });
});

describe("Demo Canvas across sites", () => {
  const read = async (source: unknown, definition: unknown) => {
    const config = dashboardConfigV2Schema.parse({
      version: 2,
      defaults: { range: { preset: "7d" }, comparison: { mode: "off" } },
      layout: { baseColumns: 6, items: [{ cardId: "c", size: "fat" }] },
      cards: [
        {
          id: "c",
          title: "c",
          queries: [
            {
              kind: "explore",
              id: "q",
              source,
              context: { filterMode: "inherit" },
              definition,
            },
          ],
          transforms: [],
          visualization: {
            mode: "preset",
            presetId: "metric",
            presetVersion: 1,
            bindings: { value: [{ datasetId: "q", fieldId: "n" }] },
          },
        },
      ],
    });
    return readDemoCanvasCardData({
      config,
      card: config.cards[0]!,
      // A whole team stays under the row budget over a few hours.
      timeRange: { ...timeRange, from: "2026-12-15T21:00:00Z" },
      nowMs,
    });
  };
  const team = DEMO_SITE_PROFILES[0]!.teamId;
  const members = DEMO_SITE_PROFILES.filter(({ teamId }) => teamId === team);
  const pair = members.slice(0, 2).map(({ id }) => id);

  it.each([
    {
      source: "visit",
      measures: [{ id: "n", operation: "metric", metric: "views" }],
      dimensions: [],
    },
    {
      source: "event",
      grain: "event",
      measures: [{ id: "n", operation: "count", entity: "event" }],
    },
  ])(
    "adds up the selected sites and the team for $source",
    async (definition) => {
      const total = async (source: unknown) => {
        const result = await read(source, definition);
        expect(result.queries).toMatchObject([{ status: "ok" }]);
        const cell = result.datasets[0]!.rows[0]!.values.n;
        return cell?.kind === "value" ? Number(cell.value) : 0;
      };
      const each: number[] = [];
      for (const { id } of members)
        each.push(await total({ type: "site", siteId: id }));
      expect(each[0]).toBeGreaterThan(0);
      expect(await total({ type: "sites", siteIds: pair })).toBe(
        each[0]! + each[1]!,
      );
      expect(await total({ type: "team", teamId: team })).toBe(
        each.reduce((sum, value) => sum + value, 0),
      );
    },
  );

  it("assembles whole Sessions and Visitors that agree with their visits", async () => {
    const source = { type: "sites", siteIds: pair };
    const values = async (definition: unknown) => {
      const result = await read(source, definition);
      expect(result.queries).toMatchObject([{ status: "ok" }]);
      return result.datasets[0]!.rows.map(({ values: cells }) =>
        Object.fromEntries(
          Object.entries(cells).map(([id, cell]) => [
            id,
            cell.kind === "value" ? cell.value : null,
          ]),
        ),
      );
    };
    const metrics = (...names: string[]) =>
      names.map((metric, index) => ({
        id: index ? metric : "n",
        operation: "metric",
        metric,
      }));
    const [visits] = await values({
      source: "visit",
      dimensions: [],
      measures: metrics("sessions", "visitors", "views"),
    });
    const [session] = await values({
      source: "session",
      grain: "session",
      dimensions: [],
      measures: metrics("sessions", "views", "bounces", "bounceRate"),
    });
    expect(session!.n).toBe(visits!.n);
    expect(session!.views).toBe(visits!.views);
    expect(session!.bounceRate).toBeCloseTo(
      Number(session!.bounces) / Number(session!.n),
      12,
    );
    const [visitor] = await values({
      source: "visitor",
      grain: "visitor",
      dimensions: [],
      measures: [
        ...metrics("visitors", "sessions", "views"),
        {
          id: "span",
          operation: "max",
          field: { kind: "visitor", field: "activeSpanMs" },
        },
        {
          id: "events",
          operation: "sum",
          field: { kind: "visitor", field: "events" },
        },
      ],
    });
    expect(visitor).toMatchObject({
      n: visits!.visitors,
      sessions: visits!.n,
      views: visits!.views,
    });
    expect(Number(visitor!.span)).toBeLessThan(3 * 3_600_000);
    expect(Number(visitor!.events)).toBeGreaterThan(0);

    const byEntry = await values({
      source: "session",
      grain: "session",
      dimensions: [
        { id: "entry", field: { kind: "session", field: "entryPage" } },
        { id: "at", field: { kind: "session", field: "startedAt" } },
      ],
      interval: "hour",
      measures: metrics("sessions"),
    });
    expect(byEntry.length).toBeGreaterThan(1);
    expect(byEntry.reduce((sum, { n }) => sum + Number(n), 0)).toBe(session!.n);
    const distribution = await values({
      source: "session",
      grain: "session",
      dimensions: [],
      measures: [],
      statistics: [
        {
          id: "n",
          operation: "histogram",
          field: { kind: "session", field: "views" },
          edges: [1, 2, 1000],
        },
      ],
    });
    expect(distribution.map((row) => row.n_frequency)).toEqual([
      session!.bounces,
      Number(session!.n) - Number(session!.bounces),
    ]);
  });

  it.each([
    ["visit", { kind: "visit", field: "durationMs" }, {}],
    ["session", { kind: "session", field: "durationMs" }, {}],
    [
      "event",
      { kind: "property", path: "/scoreDelta", valueType: "number" },
      { eventTargets: ["analytics-model-run"] },
    ],
  ])(
    "counts the known values behind a %s average",
    async (source, field, extra) => {
      const result = await read(
        source === "event"
          ? { type: "site", siteId: DEMO_CANVAS_EVENT_SITE_ID }
          : { type: "sites", siteIds: pair },
        {
          source,
          ...(source === "visit" ? {} : { grain: source }),
          ...extra,
          dimensions: [],
          measures: [
            { id: "n", operation: "count_present", field },
            { id: "sum", operation: "sum", field },
            { id: "mean", operation: "avg", field },
          ],
        },
      );
      expect(result.queries).toMatchObject([{ status: "ok" }]);
      const table = result.datasets[0]!;
      const { n, sum, mean } = Object.fromEntries(
        Object.entries(table.rows[0]!.values).map(([id, cell]) => [
          id,
          cell.kind === "value" ? Number(cell.value) : null,
        ]),
      );
      expect(n).toBeGreaterThan(0);
      expect(mean! / (sum! / n!)).toBeCloseTo(1, 10);
      expect(table.columns[0]).toMatchObject({
        type: "integer",
        nullable: false,
        additivity: "additive",
      });
    },
  );

  it("refuses a set with a site outside the fixture", async () => {
    const result = await read(
      { type: "sites", siteIds: [pair[0]!, "elsewhere"] },
      {
        source: "visit",
        dimensions: [],
        measures: [{ id: "n", operation: "metric", metric: "views" }],
      },
    );
    expect(result.queries).toMatchObject([{ status: "error" }]);
  });
});

describe("Demo Canvas #258 fixed-query compatibility", () => {
  it("uses a single real fixture query for the saved line and independently transformed area", async () => {
    const result = await executeDemoBrowserQuery(
      canvasSavedCardBatchRequest(
        CANVAS_POOL_PROOF_DASHBOARD_ID,
        ["line", "area", "missing"],
        { interval: "day", timeRange: { ...timeRange, kind: "absolute" } },
      ),
    );
    expect(result.status).toBe(200);
    expect(result.payload).toMatchObject({
      cards: [
        {
          cardId: "line",
          data: {
            status: "ok",
            datasets: [
              { id: "q", rows: expect.arrayContaining([expect.any(Object)]) },
            ],
          },
        },
        {
          cardId: "area",
          data: {
            status: "ok",
            datasets: [{ id: "only-this-card" }, { id: "sorted-local" }],
          },
        },
        {
          cardId: "missing",
          error: { status: 404, code: "dashboard_not_found" },
        },
      ],
      diagnostics: { providerExecutions: 1 },
    });
  });
  it("runs migrated Website Overview cards from actual fixtures with separate prior window data", async () => {
    const showcase = legacyDashboards().find(
      ({ name }) => name === "Website overview",
    );
    expect(showcase).toBeDefined();
    const config = migrateDashboardConfigV1(showcase!.config);
    const card = config.cards.find((item) =>
      item.queries.some(
        (query) => query.kind === "fixed" && query.shape === "scalar",
      ),
    );
    expect(card).toBeDefined();
    const result = await readDemoCanvasCardData({
      config,
      card: card!,
      timeRange,
      nowMs,
    });
    expect(result).toMatchObject({
      cardId: card!.id,
      status: "ok",
      // The figure, then its history from the tile's own trend query.
      datasets: expect.arrayContaining([
        expect.objectContaining({
          kind: "table",
          metadata: expect.objectContaining({
            provenance: "mock",
            totalBasis: "scalar",
          }),
        }),
      ]),
    });
  });

  it.each(["Website overview", "Web Vitals"])(
    "keeps selected private buckets for migrated %s",
    async (name) => {
      const showcase = legacyDashboards().find(
        (fixture) => fixture.name === name,
      )!;
      const config = migrateDashboardConfigV1(showcase.config);
      // A trend card, whose every query reads buckets.
      const card = config.cards.find(
        (candidate) =>
          candidate.queries.length > 0 &&
          candidate.queries.every(
            (query) => query.kind === "fixed" && query.shape === "time-series",
          ),
      )!;
      const recentRange = {
        ...timeRange,
        from: "2026-12-15T15:00:00Z",
        to: "2026-12-15T15:30:00Z",
      };
      const run = (interval: "minute" | "hour") =>
        readDemoCanvasCardData({
          config,
          card,
          timeRange: recentRange,
          nowMs,
          interval,
        });
      const detailed = await run("minute");
      const grouped = await run("hour");
      expect(detailed.status).toBe("ok");
      expect(grouped.status).toBe("ok");
      expect(detailed.datasets[0]?.metadata.grain).toBe("minute");
      expect(grouped.datasets[0]?.metadata.grain).toBe("hour");
      expect(detailed.datasets[0]?.rows.length).toBeGreaterThan(
        grouped.datasets[0]?.rows.length ?? Infinity,
      );
      const publicResult = await readCanvasCardData(config, card, {
        timeRange: recentRange,
        nowMs,
        interval: "hour",
        authorize: async () => {
          throw new Error("legacy API minute must stop before provider");
        },
        executeFixed: async () => {
          throw new Error("unexpected API call");
        },
      });
      expect(publicResult.queriesExecuted).toBe(0);
      expect(publicResult.queries[0]).toMatchObject({
        status: "error",
        code: "minute_interval_not_supported",
      });
    },
  );

  it("returns real legacy funnel progression instead of inferring from generic group totals", async () => {
    const showcase = legacyDashboards().find(
      ({ name }) => name === "Conversions",
    );
    expect(showcase).toBeDefined();
    const config = migrateDashboardConfigV1(showcase!.config);
    const card = config.cards.find((item) =>
      item.queries.some(
        (query) =>
          query.kind === "fixed" && query.definitionId === "funnel.steps",
      ),
    );
    expect(card).toBeDefined();
    const result = await readDemoCanvasCardData({
      config,
      card: card!,
      timeRange,
      nowMs,
    });
    expect(result).toMatchObject({
      cardId: card!.id,
      status: "ok",
      datasets: [
        expect.objectContaining({
          kind: "funnel",
          business: expect.objectContaining({
            progressionScope: expect.any(String),
            steps: expect.any(Array),
            summary: expect.any(Object),
          }),
          metadata: expect.objectContaining({ provenance: "mock" }),
        }),
      ],
    });
    // The demo funnels leave their steps unnamed, like most real funnels, so
    // every step must carry its matching rule for the card to name it.
    const dataset = result.status === "ok" ? result.datasets[0] : undefined;
    const steps =
      dataset?.kind === "funnel" ? dataset.business.steps : undefined;
    expect(steps?.length).toBeGreaterThan(1);
    for (const step of steps ?? []) expect(step.filterDsl).toMatch(/\S/);
  });
});

describe("Demo Canvas fixed reads across every definition", () => {
  const site = DEMO_SITE_PROFILES[0]!;
  const sources = [
    { type: "site", siteId: site.id },
    { type: "team", teamId: site.teamId },
  ] as const;
  const read = (query: Record<string, unknown>) =>
    readDemoCanvasCardData({
      config: migrateDashboardConfigV1({
        defaults: {},
        cards: [],
        layout: { baseColumns: 6, items: [], overrides: {} },
      } as never),
      card: {
        id: "probe",
        title: "",
        description: "",
        queries: [query],
        transforms: [],
        visualization: { mode: "preset", overrides: [] },
      } as unknown as DashboardCardV2,
      timeRange,
      nowMs,
    });

  it.each([
    ["unfiltered", { filterMode: "inherit", filterDsl: "" }],
    [
      "filtered",
      { filterMode: "independent", filterDsl: 'geo.country eq "US"' },
    ],
  ])(
    "answers each %s site and team query with data or a coded error",
    async (_label, context) => {
      let answered = 0;
      for (const definition of Object.values(DATA_DEFINITIONS))
        for (const source of sources) {
          if (!definition.sources.includes(source.type)) continue;
          for (const shape of source.type === "team"
            ? (definition.teamShapes ?? definition.shapes)
            : definition.shapes) {
            const result = await read({
              id: "q",
              kind:
                definition.id === "realtime.active-visitors"
                  ? "realtime"
                  : "fixed",
              definitionId: definition.id,
              shape,
              source,
              context: { ...context, scopePreference: "auto" },
              sourceParams: {},
              semanticParams: {},
            });
            for (const query of result.queries) {
              if (query.status === "error")
                expect(query.code).toMatch(/^[a-z_]+$/);
              else answered += 1;
            }
          }
        }
      expect(answered).toBeGreaterThan(20);
    },
    120_000,
  );

  it("rejects a source outside the Demo fixtures", async () => {
    const result = await read({
      id: "q",
      kind: "fixed",
      definitionId: "traffic.views",
      shape: "scalar",
      source: { type: "team", teamId: "missing" },
      context: {
        filterMode: "inherit",
        filterDsl: "",
        scopePreference: "auto",
      },
      sourceParams: {},
      semanticParams: {},
    });
    expect(result.queries[0]).toMatchObject({ status: "error" });
  });
});

describe("Demo retention cohorts", () => {
  it("orders cohorts and their periods by time", () => {
    const result = generateDemoRetention("demo-site-001", {
      from: nowMs - 5 * 86400000,
      to: nowMs,
      granularity: "day",
      timeZone: "UTC",
    }) as unknown as {
      cohorts: { bucket: number; periods: { index: number }[] }[];
    };
    const buckets = result.cohorts.map((cohort) => cohort.bucket);
    expect(buckets.length).toBeGreaterThan(1);
    expect(buckets).toEqual([...buckets].sort((a, b) => a - b));
    for (const { periods } of result.cohorts) {
      const indexes = periods.map((period) => period.index);
      expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    }
  });
});

describe("Demo browser query refusals", () => {
  it.each([
    ["https://elsewhere.invalid/api/private/overview", "GET", 404],
    ["/api/private/explore?siteId=missing", "POST", 404],
    ["/api/private/overview", "GET", 400],
    ["/api/private/overview?siteId=missing", "GET", 404],
  ] as const)("answers %s with %s %i", async (path, method, status) => {
    await expect(executeDemoBrowserQuery(path, method)).resolves.toMatchObject({
      status,
    });
  });
});

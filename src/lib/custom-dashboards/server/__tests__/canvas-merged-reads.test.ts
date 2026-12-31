// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  canvasSavedCardBatchRequest,
  canvasSavedCardRequest,
} from "@/lib/custom-dashboards/contract/canvas-http";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { createCanvasRequestScheduler } from "@/lib/custom-dashboards/query/canvas-query-scheduler";
import {
  type CategorySeries,
  categorySlices,
} from "@/lib/custom-dashboards/query/category";
import {
  executeCanvasFixed,
  mergeCanvasFixed,
} from "@/lib/custom-dashboards/server/canvas-fixed";
import { readCanvasCardData } from "@/lib/custom-dashboards/server/card-data";
import { handleDashboards } from "@/lib/custom-dashboards/server/dashboards";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import type { Env } from "@/lib/edge/types";
import { waitForAllSharedReads } from "@/test/shared-reads";

const DAY = 86_400_000;
const now = Date.parse("2026-12-16T00:00:00Z");
const dashboardId = "00000000-0000-4000-8000-000000000021";
const GOALS = ['event.name eq "signup"', 'page.path eq "/pricing"'];
const FUNNELS = [
  ['page.path eq "/"', 'event.name eq "signup"'],
  ['page.path eq "/pricing"', 'event.name eq "signup"'],
];

type Shape = "scalar" | "time-series" | "category-series" | "ordered-steps";
interface CardInput {
  readonly definitionId: string;
  readonly shape: Shape;
  readonly filterDsl?: string;
  readonly scopePreference?: "auto" | "event" | "session" | "visitor";
  readonly sourceParams?: Record<string, string>;
  readonly semanticParams?: Record<string, string>;
}
const visual = (shape: Shape) => {
  const ref = (fieldId: string) => [{ datasetId: "q", fieldId }];
  switch (shape) {
    case "scalar":
      return { presetId: "metric", bindings: { value: ref("value") } };
    case "time-series":
      return {
        presetId: "line",
        bindings: { time: ref("time"), value: ref("value") },
      };
    case "category-series":
      return {
        presetId: "table",
        bindings: { dimensions: ref("category"), measures: ref("value") },
      };
    case "ordered-steps":
      return {
        presetId: "funnel",
        bindings: { step: ref("step"), value: ref("count") },
      };
  }
};
const card = ({ definitionId, shape, ...input }: CardInput, index: number) => ({
  id: "card" + index,
  queries: [
    {
      id: "q",
      kind: "fixed",
      source: { type: "site", siteId: "a" },
      context: {
        filterMode: "inherit",
        filterDsl: input.filterDsl ?? "",
        ...(input.scopePreference
          ? { scopePreference: input.scopePreference }
          : {}),
      },
      definitionId,
      shape,
      sourceParams: input.sourceParams ?? {},
      semanticParams: input.semanticParams ?? {},
    },
  ],
  transforms: [],
  visualization: { mode: "preset", presetVersion: 1, ...visual(shape) },
});
const goal = (index: number, shape: Shape, filterDsl?: string): CardInput => ({
  definitionId: "goal.converted",
  shape,
  filterDsl,
  sourceParams: { goalId: "goal" + index },
});
const dimension = (name: string): CardInput => ({
  definitionId: "traffic.visitors",
  shape: "category-series",
  semanticParams: { dimension: name },
});

describe("cards of a dashboard that share their reads", () => {
  waitForAllSharedReads();
  let db: DatabaseSync;
  let trace: SqliteD1Trace;
  let env: Env;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(`INSERT INTO users(id,email,username,system_role) VALUES ('owner','owner@example.test','owner','user');
      INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('t','Team','team','owner');
      INSERT INTO sites(id,team_id,name,domain) VALUES ('a','t','A','a.test');
      INSERT INTO site_identities(site_pk,site_id) VALUES (1,'a');
      INSERT INTO event_names(id,site_pk,name) VALUES (1,1,'signup'),(2,1,'search');`);
    const define = db.prepare(
      "INSERT INTO analysis_definitions(id,site_id,kind,name,config_json,config_version) VALUES (?,'a',?,?,?,?)",
    );
    GOALS.forEach((filterDsl, index) =>
      define.run(
        "goal" + index,
        "goal",
        "Goal " + index,
        JSON.stringify({ filterDslVersion: 1, filterDsl }),
        1,
      ),
    );
    FUNNELS.forEach((steps, index) =>
      define.run(
        "funnel" + index,
        "funnel",
        "Funnel " + index,
        JSON.stringify({
          filterDslVersion: 1,
          progressionScope: "session",
          conversionWindowMs: null,
          steps: steps.map((filterDsl, step) => ({
            id: "step" + step,
            filterDsl,
          })),
        }),
        2,
      ),
    );
    const visit =
      db.prepare(`INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,duration_ms,device_type,browser,country,status,last_activity_at,hostname)
      VALUES (1,'a',?1,?2,?3,?4,?5,100,?6,?7,?8,'complete',?5,'demo.test')`);
    const event =
      db.prepare(`INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,properties_json,node_count,payload_bytes)
      VALUES (1,?1,?2,?3,?3,'browser',?4,'{}',1,2)`);
    for (let i = 0; i < 60; i++) {
      const at = now - 4 * DAY + i * 5_000_000;
      visit.run(
        "v" + i,
        "s" + (i >> 1),
        "u" + (i % 13),
        ["/", "/pricing", "/docs"][i % 3]!,
        at,
        ["desktop", "mobile"][i % 2]!,
        ["Chrome", "Safari", "Edge"][(i >> 1) % 3]!,
        ["US", "JP"][(i >> 2) % 2]!,
      );
      if (i % 4 !== 0) event.run("e" + i, 1 + (i % 2), at + 50, "v" + i);
    }
    trace = { preparedSql: [], bindings: [] };
    env = {
      DB: createSqliteD1Database(db, trace),
      MAIN_SECRET: "local-canvas-test-only",
    } as Env;
  });
  afterEach(() => db.close());

  const facts = () =>
    trace.preparedSql.filter((sql) => /FROM (visits|events)\b/.test(sql));

  /** Reads the cards in one batch, and then each of them in its own request. */
  async function compare(inputs: readonly CardInput[]) {
    const cards = inputs.map(card);
    const config = dashboardConfigV2Schema.parse({
      version: 2,
      defaults: { comparison: { mode: "off" } },
      layout: {
        baseColumns: 6,
        items: cards.map(({ id }) => ({ cardId: id, size: "fat" })),
        overrides: {},
      },
      cards,
    });
    db.prepare(
      `INSERT INTO dashboards(id,owner_user_id,visibility,name,config_json,config_version,revision)
      VALUES (?,'owner','private','Dashboard',?,2,1)`,
    ).run(dashboardId, JSON.stringify(config));
    const selection = {
      timeRange: {
        kind: "absolute" as const,
        from: new Date(now - 4 * DAY).toISOString(),
        to: new Date(now).toISOString(),
        timeZone: "UTC",
      },
      interval: "day" as const,
    };
    const read = async (url: string) => {
      trace.preparedSql.length = 0;
      const response = await handleDashboards(
        new Request("https://app.test" + url),
        env,
        {
          session: {
            userId: "owner",
            username: "owner",
            displayName: "owner",
            systemRole: "user",
            exp: 9_999_999_999,
          },
          dashboardId,
        },
      );
      expect(response.status).toBe(200);
      return {
        body: (await response.json()) as {
          cards: { data: CardData }[];
          data: CardData;
        },
        statements: facts().length,
      };
    };
    type CardData = { status: string; datasets: { rows: unknown }[] };
    const rows = ({ status, datasets }: CardData) => {
      expect(status).toBe("ok");
      return datasets.map((dataset) => dataset.rows);
    };
    const [first, ...rest] = cards.map(({ id }) => id);
    const batch = await read(
      canvasSavedCardBatchRequest(dashboardId, [first!, ...rest], selection),
    );
    const alone = [];
    let statements = 0;
    for (const { id } of cards) {
      const { path, params } = canvasSavedCardRequest(
        dashboardId,
        id,
        selection,
      );
      const single = await read(`${path}?${new URLSearchParams(params)}`);
      statements += single.statements;
      alone.push(rows(single.body.data));
    }
    const together = batch.body.cards.map(({ data }) => rows(data));
    expect(together).toEqual(alone);
    expect(JSON.stringify(together)).toMatch(/[1-9]/);
    return { batch: batch.statements, alone: statements };
  }

  it("reads the totals and the trends of all goals once", async () => {
    await expect(
      compare([
        goal(0, "scalar"),
        goal(0, "time-series"),
        goal(1, "scalar"),
        goal(1, "time-series"),
      ]),
    ).resolves.toEqual({ batch: 1, alone: 4 });
  });

  it("keeps goals with another filter apart", async () => {
    const mobile = 'client.deviceType eq "mobile"';
    await expect(
      compare([
        goal(0, "scalar"),
        goal(1, "scalar"),
        goal(0, "scalar", mobile),
        goal(1, "time-series", mobile),
      ]),
    ).resolves.toEqual({ batch: 2, alone: 4 });
  });

  it("reads several funnels once", async () => {
    const funnel = (index: number): CardInput => ({
      definitionId: "funnel.steps",
      shape: "ordered-steps",
      sourceParams: { funnelId: "funnel" + index },
    });
    await expect(compare([funnel(0), funnel(1)])).resolves.toEqual({
      batch: 1,
      alone: 2,
    });
  });

  it("reads more rankings at once than D1 accepts in one UNION", async () => {
    await expect(
      compare(
        [
          "client.deviceType",
          "client.browser",
          "client.osVersion",
          "client.language",
          "geo.country",
          "source.channel",
          "page.path",
        ].map(dimension),
      ),
    ).resolves.toEqual({ batch: 1, alone: 7 });
  });

  it("counts all events and their trend once", async () => {
    const event = (name: string, shape: Shape): CardInput => ({
      definitionId: "event." + name,
      shape,
    });
    await expect(
      compare([
        event("count", "scalar"),
        event("types", "scalar"),
        event("sessions", "scalar"),
        event("count", "time-series"),
      ]),
    ).resolves.toEqual({ batch: 1, alone: 4 });
  });

  it("keeps filtered mixed-sort api-v1 views breakdowns in parity with private-dashboard", async () => {
    const visit =
      db.prepare(`INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,duration_ms,device_type,browser,country,status,last_activity_at,hostname)
      VALUES (1,'a',?1,?2,?3,?4,?5,100,'desktop',?6,'CA','complete',?5,'demo.test')`);
    // 25 distinct pathnames under country='CA': /p00 has 5 views, /p01..p24 have 1 view each.
    // Total filtered views = 29; categoryRows limit (20) returns 24 views, leaving 5 for __other.
    let seq = 0;
    for (let p = 0; p < 25; p++) {
      const count = p === 0 ? 5 : 1;
      for (let c = 0; c < count; c++) {
        const at = now - 2 * DAY + seq * 60_000;
        visit.run(
          "ca-v" + seq,
          "ca-s" + seq,
          "ca-u" + (seq % 11),
          `/p${String(p).padStart(2, "0")}`,
          at,
          ["Chrome", "Safari", "Edge"][seq % 3]!,
        );
        seq++;
      }
    }

    const filterDsl = 'geo.country eq "CA"';
    const cards = [
      card(
        {
          definitionId: "traffic.views",
          shape: "category-series",
          filterDsl,
          scopePreference: "session",
          semanticParams: { dimension: "page.path" },
        },
        0,
      ),
      card(
        {
          definitionId: "traffic.visitors",
          shape: "category-series",
          filterDsl,
          scopePreference: "session",
          semanticParams: { dimension: "client.browser" },
        },
        1,
      ),
    ];
    const config = dashboardConfigV2Schema.parse({
      version: 2,
      defaults: { comparison: { mode: "off" } },
      layout: {
        baseColumns: 6,
        items: cards.map(({ id }) => ({ cardId: id, size: "fat" })),
        overrides: {},
      },
      cards,
    });
    const timeRange = {
      kind: "absolute" as const,
      from: new Date(now - 4 * DAY).toISOString(),
      to: new Date(now).toISOString(),
      timeZone: "UTC",
    };

    const runBatch = async (audience: "private-dashboard" | "api-v1") => {
      trace.preparedSql.length = 0;
      const scheduler = createCanvasRequestScheduler();
      const results = await Promise.all(
        config.cards.map((item) =>
          readCanvasCardData(config, item, {
            nowMs: now,
            privateDashboard: true,
            timeRange,
            scheduler,
            authorize: async () => [audience, "a"],
            executeFixed: (query, signal) =>
              executeCanvasFixed(env, siteQueryContext("a", audience), query, {
                signal,
                nowMs: now,
              }),
            mergeFixed: mergeCanvasFixed(audience),
          }),
        ),
      );
      return { results, sql: facts() };
    };

    const privateRead = await runBatch("private-dashboard");
    const apiV1Read = await runBatch("api-v1");

    expect(privateRead.sql).toHaveLength(1);
    expect(apiV1Read.sql).toHaveLength(1);
    // Both audiences group the visits once for all of their cards.
    expect(privateRead.sql[0]).toContain("card_page_1");
    expect(apiV1Read.sql[0]).toContain("card_page_1");

    const extractViewsDataset = (
      read: Awaited<ReturnType<typeof runBatch>>,
    ) => {
      const viewsCard = read.results[0]!;
      expect(viewsCard.status).toBe("partial");
      const dataset = viewsCard.datasets[0]!;
      const categoryShare = dataset.metadata?.categoryShare;
      const provider = dataset.metadata?.provider as
        { shareBasis?: string } | undefined;
      const totalViews =
        categoryShare?.basis === "all-views"
          ? categoryShare.denominator
          : undefined;
      const cellValue = (
        cell: (typeof dataset.rows)[number]["values"][string] | undefined,
      ) => (cell?.kind === "value" ? cell.value : undefined);
      const series: CategorySeries = {
        dimension: "page.path",
        items: dataset.rows.map((entry) => ({
          key: String(cellValue(entry.values.category) ?? ""),
          label: String(cellValue(entry.values.label) ?? ""),
          value: Number(cellValue(entry.values.value) ?? 0),
        })),
        truncated: dataset.metadata?.truncated === true,
        ...(totalViews === undefined ? {} : { totalViews }),
      };
      return {
        rows: dataset.rows,
        categoryShare,
        shareBasis: provider?.shareBasis,
        totalViews,
        slices: categorySlices(series, 20, "Other"),
      };
    };

    const privateViews = extractViewsDataset(privateRead);
    const apiV1Views = extractViewsDataset(apiV1Read);

    expect(apiV1Views).toEqual(privateViews);
    expect(apiV1Views.totalViews).toBe(29);
    expect(apiV1Views.shareBasis).toBe("all-views");
    expect(apiV1Views.categoryShare).toEqual({
      basis: "all-views",
      denominator: 29,
    });
    expect(apiV1Views.slices[0]).toMatchObject({
      key: "/p00",
      value: 5,
      synthetic: false,
      share: 5 / 29,
    });
    expect(apiV1Views.slices.at(-1)).toEqual({
      key: "__other",
      label: "Other",
      value: 5,
      synthetic: true,
      share: 5 / 29,
    });
  });
});

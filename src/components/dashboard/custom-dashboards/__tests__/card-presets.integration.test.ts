// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { canvasDistributionScene } from "@/components/dashboard/custom-dashboards/canvas-plot-distribution";
import { canvasReadyStatus } from "@/components/dashboard/custom-dashboards/canvas-render";
import { readDatasetValue } from "@/lib/analytics/dataset";
import {
  dashboardSources,
  presetAnswers,
  SOURCES,
} from "@/lib/custom-dashboards/presets/__tests__/answers";
import {
  NOW,
  openPresetDatabase,
  readPresetCard,
  REPORT,
} from "@/lib/custom-dashboards/presets/__tests__/real-data";
import {
  CARD_PRESETS,
  getCardPreset,
} from "@/lib/custom-dashboards/presets/cards";
import {
  DASHBOARD_PRESETS,
  instantiateDashboardPreset,
} from "@/lib/custom-dashboards/presets/dashboards";
import { instantiateCardPreset } from "@/lib/custom-dashboards/presets/instantiate";
import type { CardPresetValues } from "@/lib/custom-dashboards/presets/types";
import { buildCanvasViewModel } from "@/lib/custom-dashboards/query/canvas-view-model";
import type { Env } from "@/lib/edge/types";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

// A card converts into every currency it offers; none of that may wait for
// the rates service.
vi.mock("@/lib/edge/events/exchange-rates", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readRateHistories: async (_env: unknown, currencies: readonly string[]) => {
    const everyDay = new Proxy<Record<string, number>>({}, { get: () => 1 });
    return new Map(currencies.map((currency) => [currency, everyDay]));
  },
}));

let db: DatabaseSync;
let env: Env;
beforeAll(() => {
  ({ db, env } = openPresetDatabase());
});
afterAll(() => db.close());

/** Read from live connections, which this database does not hold. */
const LIVE = new Set(["online-now"]);

describe("card presets over real data", () => {
  it.each(
    CARD_PRESETS.filter(({ id }) => !LIVE.has(id)).map(
      (preset) => [preset.id, preset] as const,
    ),
  )("%s reads and draws for every answer it offers", async (_, preset) => {
    for (const values of presetAnswers(preset)) {
      const built = instantiateCardPreset(preset, values, {
        title: preset.id,
        source: (source) => source.type,
      });
      if (!built.ok) throw new Error(JSON.stringify(built.issues));
      const read = await readPresetCard(env, built.card, built.size);
      const at = JSON.stringify(values);
      expect(read.transformIssues, at).toEqual([]);
      expect(
        read.queries.filter(({ status }) => status !== "ok"),
        at,
      ).toEqual([]);
      const model = buildCanvasViewModel(
        built.card.visualization,
        read.datasets,
        read.referenceDatasets,
        built.size,
      );
      expect(model.issues, at).toEqual([]);
      expect(canvasReadyStatus(model, read.datasets), at).toBe("ready");
    }
  });
});

describe("card presets over a site nobody has visited", () => {
  let blank: ReturnType<typeof openPresetDatabase>;
  beforeAll(() => {
    blank = openPresetDatabase();
    blank.db.exec(
      "PRAGMA foreign_keys=OFF; DELETE FROM events; DELETE FROM visits;",
    );
  });
  afterAll(() => blank.db.close());

  it.each(
    CARD_PRESETS.filter(({ id }) => !LIVE.has(id)).map(
      (preset) => [preset.id, preset] as const,
    ),
  )("%s says so rather than failing", async (_, preset) => {
    for (const values of presetAnswers(preset)) {
      const built = instantiateCardPreset(preset, values, { title: preset.id });
      if (!built.ok) throw new Error(JSON.stringify(built.issues));
      const read = await readPresetCard(blank.env, built.card, built.size);
      const at = JSON.stringify(values);
      expect(read.transformIssues, at).toEqual([]);
      const model = buildCanvasViewModel(
        built.card.visualization,
        read.datasets,
        read.referenceDatasets,
        built.size,
      );
      expect(canvasReadyStatus(model, read.datasets), at).not.toBe("error");
    }
  });
});

describe("dashboard presets over real data", () => {
  it.each(DASHBOARD_PRESETS.map((preset) => [preset.id, preset] as const))(
    "%s reads and draws every card from every source",
    async (_, preset) => {
      for (const sources of dashboardSources(preset)) {
        const built = instantiateDashboardPreset(preset, sources, {
          cards: {},
          titles: {},
        });
        if (!built.ok) throw new Error(JSON.stringify(built.issues));
        const { cards, layout } = built.config;
        for (const [index, card] of cards.entries()) {
          if (LIVE.has(preset.cards[index]!.preset)) continue;
          const at = `${preset.cards[index]!.preset} ${JSON.stringify(sources)}`;
          const { size } = layout.items[index]!;
          const read = await readPresetCard(env, card, size);
          expect(
            read.queries.filter(({ status }) => status !== "ok"),
            at,
          ).toEqual([]);
          const model = buildCanvasViewModel(
            card.visualization,
            read.datasets,
            read.referenceDatasets,
            size,
          );
          expect(model.issues, at).toEqual([]);
          expect(canvasReadyStatus(model, read.datasets), at).toBe("ready");
        }
      }
    },
    60_000,
  );
});

it("preserves fractional visit durations in a single-site average", async () => {
  const fixture = openPresetDatabase();
  try {
    fixture.db.exec(`DELETE FROM events; DELETE FROM visits;
      INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname,duration_ms)
      SELECT 1,'site-a',id,id,id,'/docs',${NOW}-1,${NOW},'complete','a.test',0.5
      FROM (SELECT 'first' AS id UNION ALL SELECT 'second')`);
    const result = instantiateCardPreset(
      getCardPreset("typical-read-time")!,
      { source: SOURCES.site },
      { title: "Duration" },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const read = await readPresetCard(fixture.env, result.card, result.size);
    expect(read.status).toBe("ok");
    const table = read.datasets[0];
    if (table?.kind !== "table") throw new Error("Expected a table");
    expect(readDatasetValue(table.rows[0]!, "mean")).toEqual({
      kind: "value",
      value: 0.5,
    });
  } finally {
    fixture.db.close();
  }
});

it("shows an empty campaign chart when all visits are untagged", async () => {
  const fixture = openPresetDatabase();
  try {
    const result = instantiateCardPreset(
      getCardPreset("campaigns")!,
      { source: SOURCES.site, dimension: "utmCampaign" },
      { title: "Campaigns" },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.issues));
    const status = async () => {
      const read = await readPresetCard(fixture.env, result.card, result.size);
      expect(read.status).toBe("ok");
      expect(read.datasets.some((set) => set.rows.length)).toBe(true);
      const model = buildCanvasViewModel(
        result.card.visualization,
        read.datasets,
        read.referenceDatasets,
        result.size,
      );
      expect(model.issues).toEqual([]);
      return canvasReadyStatus(model, read.datasets);
    };
    expect(await status()).toBe("ready");
    fixture.db.exec(
      "UPDATE visits SET utm_campaign='' WHERE started_at >= " + REPORT.from,
    );
    expect(await status()).toBe("empty");
  } finally {
    fixture.db.close();
  }
});

it("renders the content dashboard with distinct millisecond durations and thousands of paths", async () => {
  const fixture = openPresetDatabase();
  try {
    fixture.db.exec(`DELETE FROM events; DELETE FROM visits;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<54359)
      INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname,duration_ms)
      SELECT 1,'site-a','v'||n,'s'||n,'u'||n,
        CASE WHEN n%3=0 THEN '/z'||(n%5) ELSE '/a'||(n%2017) END,
        ${NOW}-1-(n%29)*86400000,${NOW}-1-(n%29)*86400000,'complete','a.test',n FROM seq;`);
    const preset = DASHBOARD_PRESETS.find((p) => p.id === "content")!;
    const built = instantiateDashboardPreset(
      preset,
      dashboardSources(preset)[0]!,
      { cards: {}, titles: {} },
    );
    if (!built.ok) throw new Error(JSON.stringify(built.issues));
    for (const name of [
      "page-trend",
      "page-quality",
      "typical-read-time",
      "read-time-range",
      "read-time-distribution",
    ]) {
      const index = preset.cards.findIndex((c) => c.preset === name);
      const card = built.config.cards[index]!;
      const size = built.config.layout.items[index]!.size;
      const read = await readPresetCard(fixture.env, card, size, {
        from: NOW - 30 * 86400000,
        to: NOW,
      });
      const model = buildCanvasViewModel(
        card.visualization,
        read.datasets,
        read.referenceDatasets,
        size,
      );
      expect
        .soft(read.status, name)
        .toBe(
          ["page-quality", "typical-read-time"].includes(name)
            ? "partial"
            : "ok",
        );
      expect.soft(canvasReadyStatus(model, read.datasets), name).toBe("ready");
      const table = read.datasets.at(-1)!;
      const values = (id: string) =>
        table.rows.map((row) => {
          const cell = readDatasetValue(row, id);
          if (cell.kind !== "value") throw new Error(id);
          return cell.value;
        });
      if (name === "page-trend") {
        expect([...new Set(values("series"))].sort()).toEqual([
          "/z0",
          "/z1",
          "/z2",
          "/z3",
          "/z4",
        ]);
        expect(
          values("value")
            .map(Number)
            .reduce((a, b) => a + b, 0),
        ).toBe(Math.floor(54359 / 3));
        expect(table.totals).toBeUndefined();
      } else if (name === "read-time-distribution") {
        expect(
          values("duration_frequency")
            .map(Number)
            .reduce((a, b) => a + b, 0),
        ).toBe(54359);
      } else if (name === "read-time-range") {
        expect(table.rows).toHaveLength(29);
        // First day has the arithmetic sequence 28,57,...,54345.
        expect(Number(values("center")[0])).toBe(27186.5);
        expect(Number(values("lower")[0])).toBe(13607.25);
        expect(Number(values("upper")[0])).toBe(40765.75);
      } else {
        expect(table.rows).toHaveLength(1000);
        expect(table.totals).toBeUndefined();
        expect(values("page")[0]).toBe("/z1");
        expect(values("views")[0]).toBe(3624);
        expect(
          Number(values(name === "page-quality" ? "duration" : "mean")[0]),
        ).toBe(27178.5);
        if (name === "typical-read-time")
          expect(Number(values("median")[0])).toBe(27178.5);
      }
    }
  } finally {
    fixture.db.close();
  }
}, 30000);

it("keeps short visits apart when a few last for hours, in both periods", async () => {
  const fixture = openPresetDatabase();
  try {
    const DAY = 86_400_000;
    const report = { from: NOW - 7 * DAY, to: NOW };
    // 960 visits of 1 to 96 seconds, and a last one of ten hours. Last period
    // held twelve hours more than that bin does.
    fixture.db.exec(`DELETE FROM events; DELETE FROM visits;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<961)
      INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname,device_type,duration_ms)
      SELECT 1,'site-a',period||n,'s'||period||n,'u'||n,'/docs',at,at,'complete','a.test','desktop',
        CASE WHEN n<961 THEN 1000+(n-1)*99 ELSE long END
      FROM seq JOIN (
        SELECT 'now' AS period,${NOW - DAY} AS at,10*3600000 AS long
        UNION ALL SELECT 'then',${NOW - 8 * DAY},24*3600000);`);
    const read = async (id: string) => {
      const built = instantiateCardPreset(
        getCardPreset(id)!,
        { source: SOURCES.site },
        { title: id },
      );
      if (!built.ok) throw new Error(JSON.stringify(built.issues));
      const card = {
        ...built.card,
        queries: built.card.queries.map((query) => ({
          ...query,
          context: { ...query.context, comparison: "inherit" as const },
        })),
      };
      const result = await readPresetCard(
        fixture.env,
        card,
        built.size,
        report,
      );
      expect(result.status, id).toBe("ok");
      const model = buildCanvasViewModel(
        card.visualization,
        result.datasets,
        result.referenceDatasets,
        built.size,
      );
      expect(model.issues, id).toEqual([]);
      return { model, result, size: built.size };
    };
    const sceneOf = ({ model, size }: Awaited<ReturnType<typeof read>>) =>
      canvasDistributionScene({
        model,
        size,
        locale: "en",
        messages: getRuntimeMessages("en"),
      })!;

    const histogram = sceneOf(await read("read-time-distribution"));
    expect(histogram.xAxis.ticks.map(histogram.xFormat)).toEqual([
      "1s",
      "2s",
      "5s",
      "10s",
      "30s",
      "1m",
      "2m",
      "5m",
      "10m",
      "30m",
      "1h",
      "2h",
      "12h",
    ]);
    const heights = histogram.bins.map(({ height }) => height);
    expect(heights.reduce((a, b) => a + b, 0)).toBe(961);
    expect(Math.max(...heights)).toBeLessThan(961 / 2);
    // The same bins hold last period, but for its longest visit.
    expect(histogram.reference?.bins.map(({ height }) => height)).toEqual([
      ...heights.slice(0, -1),
      0,
    ]);
    expect(histogram.note).toBe("Previous period 1 outside range");

    const cdf = sceneOf(await read("read-time-share"));
    expect(cdf.rows.at(-1)?.values).toEqual({ g0: 1 });

    const { result } = await read("session-length-by-device");
    expect(result.datasets[0]?.metadata.provider).toMatchObject({
      statistics: [{ statistics: { length: { spacing: "widening" } } }],
    });
  } finally {
    fixture.db.close();
  }
});

it("pins reference pathnames to current top-N series under native comparison and high cardinality", async () => {
  const fixture = openPresetDatabase();
  try {
    const DAY = 86_400_000;
    const report = { from: NOW - 7 * DAY, to: NOW };
    const currAt = NOW - 2 * DAY;
    const refAt = NOW - 9 * DAY;
    fixture.db.exec(`DELETE FROM events; DELETE FROM visits;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<1200)
      INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname,duration_ms)
      SELECT 1,'site-a','ct'||n,'sct'||n,'uct'||n,'/tail-curr-'||n,${currAt},${currAt},'complete','a.test',1000 FROM seq
      UNION ALL
      SELECT 1,'site-a','rt'||n,'srt'||n,'urt'||n,'/tail-ref-'||n,${refAt},${refAt},'complete','a.test',1000 FROM seq;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<100)
      INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname,duration_ms)
      SELECT 1,'site-a','cl'||n,'scl'||n,'ucl'||n,'/launch',${currAt},${currAt},'complete','a.test',1000 FROM seq WHERE n<=50
      UNION ALL
      SELECT 1,'site-a','ch'||n,'sch'||n,'uch'||n,'/home',${currAt},${currAt},'complete','a.test',1000 FROM seq WHERE n<=40
      UNION ALL
      SELECT 1,'site-a','ca'||n,'sca'||n,'uca'||n,'/legacy-a',${currAt},${currAt},'complete','a.test',1000 FROM seq WHERE n<=10
      UNION ALL
      SELECT 1,'site-a','cb'||n,'scb'||n,'ucb'||n,'/legacy-b',${currAt},${currAt},'complete','a.test',1000 FROM seq WHERE n<=10
      UNION ALL
      SELECT 1,'site-a','ra'||n,'sra'||n,'ura'||n,'/legacy-a',${refAt},${refAt},'complete','a.test',1000 FROM seq WHERE n<=100
      UNION ALL
      SELECT 1,'site-a','rb'||n,'srb'||n,'urb'||n,'/legacy-b',${refAt},${refAt},'complete','a.test',1000 FROM seq WHERE n<=80
      UNION ALL
      SELECT 1,'site-a','rl'||n,'srl'||n,'url'||n,'/launch',${refAt},${refAt},'complete','a.test',1000 FROM seq WHERE n<=20
      UNION ALL
      SELECT 1,'site-a','rh'||n,'srh'||n,'urh'||n,'/home',${refAt},${refAt},'complete','a.test',1000 FROM seq WHERE n<=10;`);
    const built = instantiateCardPreset(
      getCardPreset("page-trend")!,
      { source: SOURCES.site, interval: "day" },
      { title: "Compared page trend" },
    );
    if (!built.ok) throw new Error(JSON.stringify(built.issues));
    const card = {
      ...built.card,
      queries: built.card.queries.map((query) => ({
        ...query,
        context: { ...query.context, comparison: "inherit" as const },
      })),
      transforms: built.card.transforms.map((step) =>
        step.kind === "seriesSplit"
          ? { ...step, params: { ...step.params, limit: 2 } }
          : step,
      ),
    };
    const read = await readPresetCard(fixture.env, card, built.size, report);
    expect(read.queries).toHaveLength(1);
    const query = read.queries[0];
    if (!query || query.status === "error")
      throw new Error("Expected successful query");
    expect(query.status).toBe("ok");
    const sumBySeries = (
      dataset: (typeof read.datasets)[number] | undefined,
    ) => {
      if (dataset?.kind !== "table") throw new Error("Expected table dataset");
      const totals: Record<string, number> = {};
      for (const row of dataset.rows) {
        const series = readDatasetValue(row, "series");
        const value = readDatasetValue(row, "value");
        if (series.kind !== "value" || value.kind !== "value")
          throw new Error("Expected series and value");
        const key = String(series.value);
        totals[key] = (totals[key] ?? 0) + Number(value.value);
      }
      return totals;
    };
    expect(sumBySeries(query.current)).toEqual({
      "/launch": 50,
      "/home": 40,
    });
    expect(sumBySeries(read.datasets.at(-1))).toEqual({
      "/launch": 50,
      "/home": 40,
    });
    expect(sumBySeries(query.reference)).toEqual({
      "/launch": 20,
      "/home": 10,
    });
  } finally {
    fixture.db.close();
  }
}, 30000);

it("returns empty reference rows when current period has no visits under pageSeriesLimit comparison", async () => {
  const fixture = openPresetDatabase();
  try {
    const DAY = 86_400_000;
    const report = { from: NOW - 7 * DAY, to: NOW };
    const refAt = NOW - 9 * DAY;
    fixture.db.exec(`DELETE FROM events; DELETE FROM visits;
      INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname,duration_ms)
      VALUES
        (1,'site-a','r1','sr1','ur1','/legacy-a',${refAt},${refAt},'complete','a.test',1000),
        (1,'site-a','r2','sr2','ur2','/legacy-b',${refAt},${refAt},'complete','a.test',1000);`);
    const built = instantiateCardPreset(
      getCardPreset("page-trend")!,
      { source: SOURCES.site, interval: "day" },
      { title: "Empty compared page trend" },
    );
    if (!built.ok) throw new Error(JSON.stringify(built.issues));
    const card = {
      ...built.card,
      queries: built.card.queries.map((query) => ({
        ...query,
        context: { ...query.context, comparison: "inherit" as const },
      })),
      transforms: built.card.transforms.map((step) =>
        step.kind === "seriesSplit"
          ? { ...step, params: { ...step.params, limit: 2 } }
          : step,
      ),
    };
    const read = await readPresetCard(fixture.env, card, built.size, report);
    expect(read.queries).toHaveLength(1);
    const query = read.queries[0];
    if (!query || query.status === "error")
      throw new Error("Expected successful query");
    expect(query.status).toBe("ok");
    expect(query.current.rows).toEqual([]);
    expect(query.reference?.rows).toEqual([]);
  } finally {
    fixture.db.close();
  }
});

it("keeps a month of grouped Canvas results complete across 18 sites", async () => {
  const large = openPresetDatabase();
  try {
    // Reuse visitor IDs across sites. The largest site alone exceeds the
    // raw visit limit, and 540 daily site groups span multiple API pages.
    large.db.exec(`DELETE FROM events; DELETE FROM visits;
      WITH RECURSIVE seq(n) AS (SELECT 3 UNION ALL SELECT n+1 FROM seq WHERE n<18)
      INSERT INTO sites(id,team_id,name,domain) SELECT 'site-'||n,'team-a','S'||n,n||'.test' FROM seq;
      INSERT INTO site_identities(site_pk,site_id) SELECT CAST(substr(id,6) AS INTEGER),id FROM sites WHERE id NOT IN ('site-a','site-b');
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<73356)
      INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname,device_type,referrer_host,utm_campaign,duration_ms,country)
      SELECT site_pk, site_id,'big'||n,'s'||(n/3),'v'||(n%20),'/page'||(n%4),${NOW}-1-(n%30)*86400000,${NOW}-1-(n%30)*86400000,'complete','a.test','mobile','test.net','post',CASE WHEN n%3=0 THEN 4000 ELSE 1000 END,'US' FROM seq JOIN site_identities ON site_pk=CASE WHEN n<=55912 THEN 1 ELSE 2+n%17 END;`);
    const report = { from: NOW - 30 * 86_400_000, to: NOW };
    const overview = DASHBOARD_PRESETS.find(
      ({ id }) => id === "team-overview",
    )!;
    const built = instantiateDashboardPreset(
      overview,
      dashboardSources(overview)[0]!,
      { cards: {}, titles: {} },
    );
    if (!built.ok) throw new Error(JSON.stringify(built.issues));
    for (const name of [
      "site-trend",
      "top-pages",
      "top-sources",
      "top-places",
    ]) {
      const i = overview.cards.findIndex((c) => c.preset === name);
      const card = built.config.cards[i]!;
      const size = built.config.layout.items[i]!.size;
      const read = await readPresetCard(large.env, card, size, report);
      expect(read.status, name).toBe("ok");
      const model = buildCanvasViewModel(
        card.visualization,
        read.datasets,
        read.referenceDatasets,
        size,
      );
      expect(canvasReadyStatus(model, read.datasets), name).toBe("ready");
      const table = read.datasets[0];
      if (table?.kind !== "table") throw new Error(name);
      const values = table.rows.map((row) => {
        const cell = readDatasetValue(row, "value");
        if (cell.kind !== "value") throw new Error(name);
        return Number(cell.value);
      });
      if (name === "site-trend") {
        expect(values).toHaveLength(540);
        expect(values.reduce((a, b) => a + b, 0)).toBe(73_356);
      } else if (name === "top-pages")
        expect(values).toEqual([18339, 18339, 18339, 18339]);
      else expect(values).toEqual([18 * 20]);
    }
    for (const name of [
      "typical-read-time",
      "read-time-distribution",
      "session-depth",
      "visit-frequency",
      "session-length-by-device",
      "source-quality",
    ]) {
      const result = instantiateCardPreset(
        getCardPreset(name)!,
        { source: SOURCES.site },
        { title: name },
      );
      if (!result.ok) throw new Error(JSON.stringify(result.issues));
      const read = await readPresetCard(
        large.env,
        result.card,
        result.size,
        report,
      );
      expect(read.status, name).toBe("ok");
      if (name === "typical-read-time") {
        const table = read.datasets[0];
        if (table?.kind !== "table") throw new Error(name);
        expect(table.rows).toHaveLength(4);
        for (const row of table.rows)
          expect(readDatasetValue(row, "median")).toMatchObject({
            kind: "value",
            value: "1000",
          });
      }
    }
    // More than 1,000 paths. The most viewed path sorts after all the
    // one-off paths, so limiting groups before ranking loses it.
    large.db.exec(
      "UPDATE visits SET pathname=CASE WHEN site_pk=2 THEN '/'||visit_id ELSE '/z-popular' END",
    );
    large.db
      .prepare("UPDATE visits SET pathname=? WHERE site_pk=3")
      .run("/" + "a".repeat(2047));
    const pages = overview.cards.findIndex((c) => c.preset === "top-pages");
    const overflow = await readPresetCard(
      large.env,
      built.config.cards[pages]!,
      built.config.layout.items[pages]!.size,
      report,
    );
    expect(overflow.status).toBe("partial");
    const ranked = overflow.datasets[0]!;
    expect(ranked.metadata).toMatchObject({
      completeness: "partial",
      truncated: true,
      rankLimit: 1000,
    });
    expect(ranked.totals).toBeUndefined();
    expect(ranked.rows).toHaveLength(1000);
    const expected = large.db
      .prepare(
        "SELECT pathname, count(*) AS views FROM visits GROUP BY pathname ORDER BY views DESC, pathname LIMIT 1000",
      )
      .all();
    expect(ranked.rows.map((row) => row.values)).toEqual(
      expected.map(({ pathname, views }) => ({
        category: { kind: "value", value: pathname },
        value: { kind: "value", value: views },
      })),
    );
    const model = buildCanvasViewModel(
      built.config.cards[pages]!.visualization,
      overflow.datasets,
      overflow.referenceDatasets,
      built.config.layout.items[pages]!.size,
    );
    expect(canvasReadyStatus(model, overflow.datasets)).toBe("ready");
    expect(model.partial).toBe(true);
    expect(model.roles.measures?.[0]?.dataset.metadata.rankLimit).toBe(1000);
    // An ascending query must not be silently answered with the top paths.
    const unranked = structuredClone(built.config.cards[pages]!);
    const query = unranked.queries[0]!;
    if (query.kind !== "explore") throw new Error("Expected Explore");
    query.definition.sort = { id: "value", direction: "asc" };
    const rejected = await readPresetCard(
      large.env,
      unranked,
      built.config.layout.items[pages]!.size,
      report,
    );
    expect(rejected.queries).toMatchObject([
      { status: "error", code: "query-cost-exceeded" },
    ]);
    large.db
      .prepare("UPDATE visits SET pathname=? || visit_id WHERE site_pk=2")
      .run("/" + "a".repeat(600));
    const tooWide = await readPresetCard(
      large.env,
      built.config.cards[pages]!,
      built.config.layout.items[pages]!.size,
      report,
    );
    expect(tooWide.queries).toMatchObject([
      { status: "error", code: "query-cost-exceeded" },
    ]);
  } finally {
    large.db.close();
  }
}, 30_000);

/** What a preset's card shows: one row of bound values per data row. */
async function shown(id: string, answers: CardPresetValues, role = "value") {
  const built = instantiateCardPreset(getCardPreset(id)!, answers, {
    title: id,
  });
  if (!built.ok) throw new Error(JSON.stringify(built.issues));
  const read = await readPresetCard(env, built.card, built.size);
  const { visualization } = built.card;
  if (visualization.mode !== "preset") throw new Error("Expected a preset");
  const refs = visualization.bindings[role] ?? [];
  const table = read.datasets.find((d) => d.id === refs[0]?.datasetId);
  if (table?.kind !== "table") throw new Error("Expected a table");
  return table.rows.map((row) =>
    refs.map(({ fieldId }) => {
      const value = readDatasetValue(row, fieldId);
      return value.kind === "value" ? value.value : null;
    }),
  );
}

/** Facts of the report window, straight from the stored rows. */
const VISITS = `(SELECT * FROM visits
  WHERE started_at>=${REPORT.from} AND started_at<${REPORT.to})`;
const EVENTS = `(SELECT * FROM events
  WHERE occurred_at>=${REPORT.from} AND occurred_at<${REPORT.to})`;
const facts = (sql: string) =>
  db
    .prepare(sql)
    .all()
    .map((row) => Object.values(row) as number[]);

describe("card preset figures against the stored rows", () => {
  const MEMBERS = {
    site: "site_id='site-a'",
    sites: "1",
    team: "1",
  } as const;
  const FIGURES = {
    "traffic.views": "count(*)",
    "traffic.visitors": "count(DISTINCT visitor_id)",
    "traffic.sessions": "count(DISTINCT session_id)",
    // Reports round a session's time to the millisecond; Explore does not.
    "traffic.avg-duration":
      "round(sum(duration_ms)*1.0/count(DISTINCT session_id))",
    "traffic.views-per-session": "count(*)*1.0/count(DISTINCT session_id)",
    "traffic.bounce-rate": `(SELECT avg(n=1) FROM (SELECT count(*) AS n
      FROM ${VISITS} WHERE $members GROUP BY session_id))`,
  } as const;
  it.each(["site", "sites", "team"] as const)(
    "measures traffic of a %s",
    async (kind) => {
      for (const [metric, sql] of Object.entries(FIGURES)) {
        const [[value]] = (await shown("traffic-kpi", {
          source: SOURCES[kind],
          metric,
        })) as [[number]];
        const [[expected]] = facts(
          `SELECT ${sql.replace("$members", MEMBERS[kind])} AS v
          FROM ${VISITS} WHERE ${MEMBERS[kind]}`,
        ) as [[number]];
        expect(
          metric === "traffic.avg-duration" ? Math.round(value) : value,
          metric,
        ).toBeCloseTo(expected, 9);
      }
    },
  );

  it("ranks sites by their views", async () => {
    const sites = await shown(
      "site-ranking",
      { source: SOURCES.team, metric: "traffic.views" },
      "measures",
    );
    expect(sites.flat()).toEqual(
      facts(`SELECT count(*) AS n FROM ${VISITS}
        GROUP BY site_id ORDER BY n DESC`).flat(),
    );
  });

  it("shares participation and conversion over visitors and sessions", async () => {
    const source = SOURCES.site;
    const [[share]] = (await shown("event-participation", { source })) as [
      [number],
    ];
    const [[expected]] = facts(`SELECT
      (SELECT count(DISTINCT v.visitor_id) FROM ${EVENTS} e
        JOIN visits v ON v.visit_id=e.visit_id AND v.site_pk=e.site_pk)*1.0/
      (SELECT count(DISTINCT visitor_id) FROM ${VISITS}
        WHERE site_id='site-a') AS v`) as [[number]];
    expect(share).toBeCloseTo(expected, 9);
  });

  it("reduces an event property", async () => {
    const [figures] = (await shown(
      "property-statistics",
      { source: SOURCES.site, event: "custom:signup", property: "/property" },
      "values",
    )) as [number[]];
    const values = facts(`SELECT json_extract(properties_json,'$.property') AS v
      FROM ${EVENTS} ORDER BY v`).flat();
    const sum = values.reduce((total, value) => total + value, 0);
    const at = (q: number) => {
      const position = (values.length - 1) * q;
      const low = values[Math.floor(position)]!;
      return low + (values[Math.ceil(position)]! - low) * (position % 1);
    };
    expect(values.length).toBeGreaterThan(20);
    for (const [index, expected] of [
      sum,
      sum / values.length,
      at(0.5),
      at(0.9),
    ].entries())
      expect(Number(figures[index]), String(index)).toBeCloseTo(expected, 6);
  });

  it("weighs a week's reading time by its views", async () => {
    for (const kind of ["site", "sites"] as const) {
      const weeks = await shown("weighted-read-time", {
        source: SOURCES[kind],
      });
      // Monday-based weeks in the report's time zone.
      const expected = facts(`SELECT avg(duration_ms) AS v FROM ${VISITS}
        WHERE ${MEMBERS[kind]}
        GROUP BY date(started_at/1000,'unixepoch','weekday 0','-6 days')
        ORDER BY min(started_at)`);
      expect(weeks).toHaveLength(expected.length);
      weeks.forEach(([value], index) =>
        expect(value).toBeCloseTo(expected[index]![0]!, 6),
      );
    }
  });

  it("averages the last seven days along the views they had", async () => {
    const points = await shown("moving-average", {
      source: SOURCES.site,
      metric: "traffic.views",
    });
    const views = points.map(([value]) => Number(value));
    expect(views.reduce((a, b) => a + b, 0)).toBe(
      facts(
        `SELECT count(*) AS n FROM ${VISITS} WHERE site_id='site-a'`,
      )[0]![0],
    );
    points.forEach(([, average], index) => {
      const frame = views.slice(Math.max(0, index - 6), index + 1);
      expect(average).toBeCloseTo(
        frame.reduce((a, b) => a + b, 0) / frame.length,
        9,
      );
    });
  });

  it("preserves equal-weight 7-day moving averages for daily distinct visitors and sessions", async () => {
    for (const metric of ["traffic.visitors", "traffic.sessions"] as const) {
      const points = await shown("moving-average", {
        source: SOURCES.site,
        metric,
      });
      expect(points.length).toBeGreaterThan(0);
      const daily = points.map(([value]) => Number(value));
      points.forEach(([, average], index) => {
        const frame = daily.slice(Math.max(0, index - 6), index + 1);
        expect(average).toBeCloseTo(
          frame.reduce((a, b) => a + b, 0) / frame.length,
          9,
        );
      });
    }
  });
});

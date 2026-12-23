// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  type DashboardCardV2,
  type DashboardConfigV2,
  migrateDashboardConfigV1,
} from "@/lib/custom-dashboards/contract/config-v2";
import { demoShowcaseDashboards } from "@/lib/custom-dashboards/demo/showcase";
import {
  type CanvasCardRead,
  readCanvasCardData,
} from "@/lib/custom-dashboards/server/card-data";
import { instantiateTemplate } from "@/lib/custom-dashboards/templates";
import { generateDemoOverview } from "@/lib/demo/analytics/overview";
import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";
import { generateDemoTeamDashboard } from "@/lib/demo/realtime/team-dashboard";

import { readDemoCanvasCardData } from "./canvas-card-data";

const nowMs = Date.parse("2026-12-16T16:00:00Z");
const timeRange = {
  kind: "absolute",
  from: "2026-12-01T00:00:00Z",
  to: "2026-12-15T00:00:00Z",
  timeZone: "UTC",
};

function showcase(suffix: string): DashboardConfigV2 {
  const fixture = demoShowcaseDashboards().find(({ id }) =>
    id.endsWith(suffix),
  );
  expect(fixture).toBeDefined();
  return migrateDashboardConfigV1(fixture!.config);
}

type FixedQuery = Extract<
  DashboardCardV2["queries"][number],
  { kind: "fixed" }
>;

function fixedQueries(card: DashboardCardV2): FixedQuery[] {
  return card.queries.filter(
    (query): query is FixedQuery => query.kind === "fixed",
  );
}

function findCard(
  config: DashboardConfigV2,
  match: (query: FixedQuery) => boolean,
): DashboardCardV2 {
  // A card led by the query, before one that only reads it as a history.
  const card =
    config.cards.find((candidate) => {
      const [lead] = fixedQueries(candidate);
      return lead !== undefined && match(lead);
    }) ?? config.cards.find((candidate) => fixedQueries(candidate).some(match));
  expect(card).toBeDefined();
  return card!;
}

/** Numbers of one field across the first dataset's rows. */
function column(read: CanvasCardRead, field: string): number[] {
  const rows = read.datasets[0]?.rows ?? [];
  return rows.map((row) => {
    const cell = (row.values as Record<string, unknown>)[field] as
      { kind: string; value: unknown } | undefined;
    expect(cell?.kind).toBe("value");
    return Number(cell!.value);
  });
}

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

describe("migrated V1 Demo dashboards read the same fixture figures as V1", () => {
  it("serves unfiltered team reads from the classic team fixture", async () => {
    const config = showcase("d002");
    const scalar = findCard(
      config,
      (query) =>
        query.source.type === "team" &&
        query.shape === "scalar" &&
        query.definitionId === "traffic.visitors",
    );
    const series = findCard(
      config,
      (query) =>
        query.source.type === "team" &&
        query.shape === "time-series" &&
        query.definitionId === "traffic.visitors",
    );
    const teamId = fixedQueries(scalar)[0]!.source;
    expect(teamId.type).toBe("team");
    const classic = generateDemoTeamDashboard(
      teamId.type === "team" ? teamId.teamId : "",
      {
        from: Date.parse(timeRange.from),
        to: Date.parse(timeRange.to),
        interval: "day",
        timeZone: "UTC",
      },
    ) as {
      data: {
        sites: { overview: { visitors: number } }[];
        trend: { sites: { visitors: number }[] }[];
      };
    };
    const started = performance.now();
    const total = await readDemoCanvasCardData({
      config,
      card: scalar,
      timeRange,
      nowMs,
    });
    const trend = await readDemoCanvasCardData({
      config,
      card: series,
      timeRange,
      nowMs,
      interval: "day",
    });
    // The fact-based fallback took seconds per team read.
    expect(performance.now() - started).toBeLessThan(2000);
    expect(total.status).toBe("ok");
    expect(trend.status).toBe("ok");
    expect(column(total, "value")).toEqual([
      sum(classic.data.sites.map((site) => site.overview.visitors)),
    ]);
    expect(column(trend, "value")).toEqual(
      classic.data.trend.map((point) =>
        sum(point.sites.map((site) => site.visitors)),
      ),
    );
  });

  it("matches filtered team scalars, site ranks and hourly points to its individual Demo sites", async () => {
    const config = showcase("d002");
    const range = {
      ...timeRange,
      from: "2026-12-14T08:00:00Z",
      to: "2026-12-14T10:59:59Z",
    };
    const dsl = 'client.deviceType eq "mobile"';
    const metric = findCard(
      config,
      (q) => q.shape === "scalar" && q.definitionId === "traffic.bounce-rate",
    );
    const trend = findCard(
      config,
      (q) => q.shape === "time-series" && q.definitionId === "traffic.views",
    );
    const ranking = findCard(
      config,
      (q) =>
        q.shape === "category-series" &&
        q.definitionId === "traffic.visitors" &&
        q.semanticParams.dimension === "site",
    );
    const source = fixedQueries(metric)[0]!.source;
    if (source.type !== "team") throw Error("expected a team fixture");
    const params = {
      from: Date.parse(range.from),
      to: Date.parse(range.to),
      nowMs,
      timeZone: "UTC",
      interval: "hour",
      includeDetail: 1,
      scope: "auto",
      __filterDsl: dsl,
    };
    const sites = DEMO_SITE_PROFILES.filter(
      (site) => site.teamId === source.teamId,
    ).map((site) => {
      const overview = generateDemoOverview(site.id, {
        ...params,
        siteId: site.id,
      }) as {
        data: { sessions: number; bounces: number; visitors: number };
        detail: { data: Array<{ timestampMs: number; views: number }> };
      };
      return { id: site.id, ...overview };
    });
    expect(sites.length).toBeGreaterThan(1);
    const read = (card: DashboardCardV2, teamId = source.teamId) =>
      readDemoCanvasCardData({
        config,
        card: {
          ...card,
          queries: card.queries.map((q) =>
            q.kind !== "fixed"
              ? q
              : {
                  ...q,
                  source: { type: "team" as const, teamId },
                  context: {
                    ...q.context,
                    filterMode: "independent" as const,
                    filterDsl: dsl,
                    comparison: "never" as const,
                  },
                },
          ),
        },
        interval: "hour",
        timeRange: range,
        nowMs,
      });
    const scalar = await read(metric);
    const sessions = sum(sites.map((site) => site.data.sessions));
    expect(sessions).toBeGreaterThan(0);
    expect(scalar.status).toBe("ok");
    expect(column(scalar, "value")).toEqual([
      sum(sites.map((site) => site.data.bounces)) / sessions,
    ]);

    const byTimestamp = new Map<number, number>();
    for (const site of sites)
      for (const point of site.detail.data) {
        byTimestamp.set(
          point.timestampMs,
          (byTimestamp.get(point.timestampMs) ?? 0) + point.views,
        );
      }
    const buckets = [...byTimestamp.entries()].sort(([a], [b]) => a - b);
    expect(buckets).toHaveLength(3);
    const timeseries = await read(trend);
    expect(timeseries.status).toBe("ok");
    expect(column(timeseries, "time")).toEqual(
      buckets.map(([timestamp]) => timestamp),
    );
    expect(column(timeseries, "value")).toEqual(
      buckets.map(([, views]) => views),
    );

    // This fixture has fewer sites than the public card limit (20); none
    // should disappear, and equal values must be ordered by stable site ID.
    expect(sites.length).toBeLessThanOrEqual(20);
    const ordered = [...sites].sort(
      (a, b) => b.data.visitors - a.data.visitors || a.id.localeCompare(b.id),
    );
    const ranks = await read(ranking);
    expect(ranks.status).toBe("ok");
    expect(ranks.datasets[0]?.rows.map((row) => row.values.category)).toEqual(
      ordered.map((site) => ({ kind: "value", value: site.id })),
    );
    expect(column(ranks, "value")).toEqual(
      ordered.map((site) => site.data.visitors),
    );
    expect(ranks.datasets[0]?.metadata).toMatchObject({
      provenance: "mock",
      truncated: false,
    });

    const unavailable = await read(metric, "absent-team");
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.datasets.flatMap((dataset) => dataset.rows)).toEqual([]);
  });

  it("applies a card's own fixed filter to goal fixtures (Mobile signups)", async () => {
    const config = showcase("d003");
    const card = findCard(config, (query) =>
      (query.context?.filterDsl ?? "").includes("mobile"),
    );
    const unfiltered: DashboardCardV2 = {
      ...card,
      queries: card.queries.map((query) =>
        query.kind === "fixed" && query.context
          ? {
              ...query,
              context: { ...query.context, filterDsl: "" },
            }
          : query,
      ),
    };
    const read = (target: DashboardCardV2) =>
      readDemoCanvasCardData({ config, card: target, timeRange, nowMs });
    const [mobile, all] = await Promise.all([read(card), read(unfiltered)]);
    expect(mobile.status).toBe("ok");
    expect(all.status).toBe("ok");
    const [mobileValue] = column(mobile, "value");
    const [allValue] = column(all, "value");
    expect(mobileValue).toBeGreaterThan(0);
    expect(mobileValue).not.toBe(allValue);
    // Deterministic: the same filter yields the same figure.
    expect(column(await read(card), "value")).toEqual([mobileValue]);
  });

  it("binds a migrated radar's axis to the fixed category field", async () => {
    // No preset uses a radar any more, so build one the way presets did.
    const radarConfig = instantiateTemplate(
      {
        id: "radar",
        version: 1,
        sourceSlots: ["primary"],
        cards: [
          {
            visualization: "radar",
            size: "bigCube",
            slots: {
              axes: {
                definitionId: "traffic.visitors",
                shape: "category-series",
                semanticParams: { dimension: "client.browser" },
                sources: ["primary"],
              },
            },
          },
        ],
      },
      { primary: { type: "site", siteId: "demo-site-001" } },
    );
    expect(radarConfig).toBeDefined();
    const config = migrateDashboardConfigV1(radarConfig!);
    const card = config.cards.find(
      (candidate) =>
        candidate.visualization.mode === "preset" &&
        candidate.visualization.presetId === "radar",
    );
    expect(card).toBeDefined();
    const bindings = (
      card!.visualization as { bindings: Record<string, { fieldId: string }[]> }
    ).bindings;
    expect(bindings.dimension?.map(({ fieldId }) => fieldId)).toEqual([
      "category",
    ]);
    const read = await readDemoCanvasCardData({
      config,
      card: card!,
      timeRange,
      nowMs,
    });
    expect(read.status).toBe("ok");
    const fields = read.datasets[0]?.columns.map(({ id }) => id) ?? [];
    expect(fields).toContain("category");
    expect(read.datasets[0]?.rows.length).toBeGreaterThan(0);
  });

  it.each(["d007"])(
    "returns a populated 7x24 heatmap for %s",
    async (suffix) => {
      const config = showcase(suffix);
      const card = config.cards.find(
        (candidate) =>
          candidate.visualization.mode === "preset" &&
          candidate.visualization.presetId === "heatmap",
      );
      expect(card).toBeDefined();
      const read = await readDemoCanvasCardData({
        config,
        card: card!,
        timeRange,
        nowMs,
      });
      expect(read.status).toBe("ok");
      expect(read.datasets[0]?.rows).toHaveLength(168);
      expect(sum(column(read, "value"))).toBeGreaterThan(0);
    },
  );

  it("does not start site-set history the per-card read budget cannot finish", async () => {
    const sitesConfig = instantiateTemplate(
      {
        id: "sites",
        version: 1,
        sourceSlots: ["primary"],
        cards: [
          {
            visualization: "metric",
            size: "fat",
            options: { trend: "area" },
            slots: {
              value: {
                definitionId: "traffic.visitors",
                shape: "scalar",
                sources: ["primary"],
              },
            },
          },
        ],
      },
      {
        primary: {
          type: "sites",
          siteIds: ["demo-site-001", "demo-site-002", "demo-site-003"],
        },
      },
    );
    expect(sitesConfig).toBeDefined();
    const config = migrateDashboardConfigV1(sitesConfig!);
    const card = findCard(
      config,
      (query) => query.source.type === "sites" && query.shape === "scalar",
    );
    const types: string[] = [];
    const result = await readCanvasCardData(config, card, {
      timeRange,
      nowMs,
      privateDashboard: true,
      authorize: async (intent) =>
        intent.kind === "explore"
          ? null
          : ["test", intent.input.subject.type, intent.input.subject.id],
      executeFixed: async (query) => {
        types.push(query.type);
        return {
          data:
            query.type === "overview"
              ? {
                  current: {
                    views: 3,
                    sessions: 2,
                    visitors: 1,
                    bounces: 1,
                    totalDurationMs: 10,
                  },
                }
              : { points: [] },
          meta: {},
        };
      },
      executeExplore: async () => {
        throw new Error("unexpected explore");
      },
    });
    expect(result.status).toBe("ok");
    // Three sites, current and previous windows: six reads; a history for
    // three more sites would pass the eight-read cap and be discarded.
    expect(types.filter((type) => type === "timeseries")).toEqual([]);
    expect(result.queriesExecuted).toBeLessThanOrEqual(8);
  });
});

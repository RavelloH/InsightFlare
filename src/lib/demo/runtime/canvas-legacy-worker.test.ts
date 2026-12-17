// @vitest-environment node
import { expect, it, vi } from "vitest";

import { datasetValue, type TypedDataset } from "@/lib/analytics/dataset";
import type { CanvasDashboardDetail } from "@/lib/custom-dashboards/contract/resource-v2";
import { demoShowcaseDashboards } from "@/lib/custom-dashboards/demo/showcase";
import {
  CATEGORY_DIMENSIONS,
  categoryMeasure,
  isCategoryDimension,
  supportsFullViewDistribution,
} from "@/lib/custom-dashboards/query/category";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import { eventDisplayLabel } from "@/lib/dashboard/event-display";

import { executeDemoBrowserQuery } from "./browser-query";

const nowMs = Date.parse("2026-12-16T16:00:00Z");
const timeRange = {
  kind: "absolute",
  from: "2026-12-14T00:00:00Z",
  to: "2026-12-16T00:00:00Z",
  timeZone: "UTC",
};
const window = {
  from: String(Date.parse(timeRange.from)),
  to: String(Date.parse(timeRange.to)),
  timeZone: timeRange.timeZone,
};

async function legacyQuery<T>(
  endpoint: string,
  siteId: string,
  params: Record<string, string>,
): Promise<T> {
  const search = new URLSearchParams({ siteId, ...window, ...params });
  const result = await executeDemoBrowserQuery(
    "/api/private/" + endpoint + "?" + search,
  );
  expect(result.status, endpoint).toBe(200);
  return result.payload as T;
}

function expectDatasetsWellFormed(read: CanvasCardRead, name: string) {
  expect(read.queriesExecuted, name).toBeLessThanOrEqual(8);
  expect(read.transformIssues, name).toEqual([]);
  for (const query of read.queries)
    expect(query.status, name + " " + JSON.stringify(query)).not.toBe("error");
  for (const dataset of [...read.datasets, ...read.referenceDatasets]) {
    const columns = dataset.columns.map((column) => column.id).sort();
    for (const row of dataset.rows)
      expect(Object.keys(row.values).sort(), name).toEqual(columns);
    if (dataset.metadata.factSource !== "realtime")
      expect(dataset.metadata.window, name).toBeDefined();
  }
}

async function legacyCategory(
  dataset: TypedDataset,
  siteId: string,
  dimension: keyof typeof CATEGORY_DIMENSIONS,
  measure: "views" | "sessions" | "visitors",
) {
  const category = await legacyQuery<{
    data: {
      items: readonly ({
        key?: string;
        value?: string;
        label: string;
        kind?: string;
      } & Record<"views" | "sessions" | "visitors", number>)[];
      pagination: { hasMore: boolean };
      totalViews?: number;
    };
  }>(CATEGORY_DIMENSIONS[dimension], siteId, {
    limit: "20",
    sort: measure,
    direction: "desc",
    strictFilters: "1",
    ...(dimension === "event.name" ? { compare: "previous" } : {}),
    ...(measure === "views" && supportsFullViewDistribution(dimension)
      ? { includeTotalViews: "1" }
      : {}),
  });
  expect(dataset.rows.map((row) => row.values)).toEqual(
    category.data.items.map((row) => ({
      category: datasetValue(row.key ?? row.value ?? row.label),
      label: datasetValue(
        dimension === "event.name"
          ? eventDisplayLabel(row.label, row.kind)
          : row.label,
      ),
      value: datasetValue(row[measure]),
      ...(dataset.columns.some(({ id }) => id === "views")
        ? {
            views: datasetValue(row.views),
            visitors: datasetValue(row.visitors),
            sessions: datasetValue(row.sessions),
          }
        : {}),
    })),
  );
  expect(dataset.metadata.truncated).toBe(category.data.pagination.hasMore);
  const count = category.data.items.reduce(
    (total, row) => total + row[measure],
    0,
  );
  if (count > 0)
    expect(dataset.metadata.legacyCategoryShare?.denominator).toBe(
      category.data.totalViews ?? count,
    );
}

it("preserves all eleven migrated legacy Demo dashboards through the browser Worker card route", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(nowMs);
  try {
    const fixtures = demoShowcaseDashboards();
    expect(fixtures).toHaveLength(11);
    const categoryChecks = new Set<string>();
    const represented = new Set<string>();
    let checkedCards = 0;
    let checkedMap = false;
    let checkedKpi = false;
    let checkedFormula = false;
    let checkedTrend = false;
    let checkedKpiHistory = false;
    let checkedLegacyTable = false;
    for (const fixture of fixtures) {
      const route = "/api/private/dashboards/" + fixture.id;
      const detail = await executeDemoBrowserQuery(route + "?configVersion=2");
      expect(detail.status, fixture.name).toBe(200);
      const { dashboard } = detail.payload as {
        dashboard: CanvasDashboardDetail;
      };
      expect(dashboard.storedConfigVersion).toBe(1);
      expect(dashboard.config.cards).toHaveLength(fixture.config.cards.length);
      for (const card of dashboard.config.cards) {
        const name = fixture.name + " / " + card.id;
        const params = new URLSearchParams({
          view: "data",
          cardId: card.id,
          timeRange: JSON.stringify(timeRange),
        });
        const read = await executeDemoBrowserQuery(route + "?" + params);
        expect(read.status, name).toBe(200);
        const { data } = read.payload as { data: CanvasCardRead };
        checkedCards++;
        if (card.visualization.mode !== "preset") throw new Error(name);
        const preset = card.visualization.presetId;
        represented.add(preset);
        expect(data.cardId, name).toBe(card.id);
        if (preset === "text") {
          expect(data.status, name).toBe("not_applicable");
          expect(data.queriesExecuted, name).toBe(0);
          continue;
        }
        expect(data.status, name).not.toBe("unavailable");
        expect(data.datasets.length, name).toBeGreaterThan(0);
        expectDatasetsWellFormed(data, name);
        for (const query of card.queries) {
          if (query.kind !== "fixed" || query.source.type !== "site") continue;
          const current = data.datasets.find(
            (dataset) => dataset.id === query.id,
          )!;
          const measure = categoryMeasure(query.definitionId);
          const dimension = query.semanticParams.dimension;
          const { siteId } = query.source;
          if (
            query.shape === "category-series" &&
            isCategoryDimension(dimension) &&
            measure &&
            (!categoryChecks.has(dimension) || preset === "table")
          ) {
            // Existing private Web query, not #258's narrower public projection.
            await legacyCategory(current, siteId, dimension, measure);
            categoryChecks.add(dimension);
            if (preset === "table") {
              expect(current.columns.map(({ id }) => id)).toEqual(
                expect.arrayContaining(["views", "visitors", "sessions"]),
              );
              checkedLegacyTable = true;
            }
          }
          if (!checkedMap && query.shape === "geo-series") {
            const old = await legacyQuery<{
              data: unknown;
              countryCounts: unknown;
            }>("overview-geo-points", siteId, {
              applyGeoFilter: "1",
              limit: "5000",
            });
            expect(old.data).not.toEqual([]);
            expect(current.metadata.legacyGeoPoints).toEqual({
              points: old.data,
              countryCounts: old.countryCounts,
            });
            checkedMap = true;
          }
          if (
            !checkedKpi &&
            query.shape === "scalar" &&
            query.definitionId === "traffic.views"
          ) {
            const currentViews = await legacyQuery<{ data: { views: number } }>(
              "overview",
              siteId,
              {},
            );
            const reference = data.referenceDatasets.find(
              (dataset) => dataset.id === query.id,
            );
            const referenceViews = await legacyQuery<{
              data: { views: number };
            }>("overview", siteId, {
              from: String(Date.parse("2026-12-12T00:00:00Z")),
              to: window.from,
            });
            expect(current.totals?.value).toEqual(
              datasetValue(currentViews.data.views),
            );
            expect(reference?.totals?.value).toEqual(
              datasetValue(referenceViews.data.views),
            );
            checkedKpi = true;
            const history = data.legacyTrendDatasets?.find(
              (dataset) => dataset.id === query.id,
            );
            const priorHistory = data.legacyReferenceTrendDatasets?.find(
              (dataset) => dataset.id === query.id,
            );
            if (history?.metadata.grain && priorHistory) {
              const old = await legacyQuery<{
                detail: {
                  data: readonly { timestampMs: number; views: number }[];
                };
              }>("overview", siteId, {
                includeDetail: "1",
                interval: history.metadata.grain,
              });
              expect(history.rows.map((row) => row.values)).toEqual(
                old.detail.data.map((point) => ({
                  time: datasetValue(point.timestampMs),
                  value: datasetValue(point.views),
                })),
              );
              expect(history.rows.length).toBeGreaterThan(1);
              expect(priorHistory.metadata.window?.toMs).toBe(
                Date.parse(timeRange.from),
              );
              checkedKpiHistory = true;
            }
          }
          if (query.shape === "time-series") {
            expect(current.columns.map((column) => column.id)).toEqual([
              "time",
              "value",
            ]);
            expect(current.rows, name).not.toEqual([]);
            checkedTrend = true;
          }
          if (query.shape === "cohort-matrix") {
            expect(current.kind, name).toBe("cohort");
            expect(current.rows.length, name).toBeGreaterThan(0);
          }
          if (query.shape === "ordered-steps") {
            expect(current.kind, name).toBe("funnel");
            expect(current.rows.length, name).toBeGreaterThan(0);
            const resource = await legacyQuery<{
              data: { funnel: { name: string } };
            }>("funnels", siteId, { id: String(query.sourceParams.funnelId) });
            expect(current.metadata.fixedResourceLabel, name).toEqual({
              kind: "funnel",
              name: resource.data.funnel.name,
            });
          }
          if (query.definitionId.startsWith("goal.")) {
            const resource = await legacyQuery<{
              data: { goal: { name: string } };
            }>(
              query.shape === "time-series"
                ? "goal-timeseries"
                : "goal-summary",
              siteId,
              {
                id: String(query.sourceParams.goalId),
                ...(query.shape === "time-series" ? { interval: "day" } : {}),
              },
            );
            expect(current.metadata.fixedResourceLabel, name).toEqual({
              kind: "goal",
              name: resource.data.goal.name,
            });
          }
        }
        for (const transform of card.transforms) {
          const derived = data.datasets.find(
            (dataset) => dataset.id === transform.id,
          );
          expect(derived?.rows, name).not.toEqual([]);
          expect(derived?.metadata.provenance, name).toBe("derived");
          checkedFormula = true;
          if (card.visualization.options.trend === "off")
            expect(data.legacyTrendDatasets, name).toBeUndefined();
        }
      }
    }
    expect(checkedCards).toBe(147);
    // Every preset but metric-list and radar, which the presets no longer
    // use; the "All card types" showcase still exercises both.
    expect(represented.size).toBe(14);
    expect(represented.has("metric-list")).toBe(false);
    expect(represented.has("radar")).toBe(false);
    expect(categoryChecks.has("event.name")).toBe(true);
    expect(categoryChecks.size).toBeGreaterThan(10);
    expect({
      checkedKpi,
      checkedMap,
      checkedFormula,
      checkedTrend,
      checkedKpiHistory,
      checkedLegacyTable,
    }).toEqual({
      checkedKpi: true,
      checkedMap: true,
      checkedFormula: true,
      checkedTrend: true,
      checkedKpiHistory: true,
      checkedLegacyTable: true,
    });
  } finally {
    vi.useRealTimers();
  }
}, 90_000);

it("derives legacy A–F sparkline from real per-bucket goal data without changing its scalar or saved card", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(nowMs);
  try {
    const fixture = demoShowcaseDashboards().find(
      ({ name }) => name === "Conversions",
    )!;
    const route = "/api/private/dashboards/" + fixture.id;
    const detail = await executeDemoBrowserQuery(route + "?configVersion=2");
    const { dashboard } = detail.payload as {
      dashboard: CanvasDashboardDetail;
    };
    const source = dashboard.config.cards.find(
      (card) => card.transforms.length,
    )!;
    if (source.visualization.mode !== "preset")
      throw new Error("expected migrated metric");
    const card = {
      ...source,
      visualization: {
        ...source.visualization,
        options: { ...source.visualization.options, trend: "sparkline" },
      },
    };
    const params = new URLSearchParams({ view: "data", cardId: card.id });
    const savedParams = new URLSearchParams(params);
    savedParams.set("timeRange", JSON.stringify(timeRange));
    const saved = await executeDemoBrowserQuery(route + "?" + savedParams);
    const draft = await executeDemoBrowserQuery(route + "?" + params, "POST", {
      config: {
        ...dashboard.config,
        cards: dashboard.config.cards.map((item) =>
          item.id === card.id ? card : item,
        ),
      },
      timeRange,
    });
    expect(draft.status).toBe(200);
    const { data } = draft.payload as { data: CanvasCardRead };
    const { data: original } = saved.payload as { data: CanvasCardRead };
    expect(data.datasets).toEqual(original.datasets);
    expect(data.queriesExecuted).toBeLessThanOrEqual(8);
    const outputs = data.legacyTrendDatasets ?? [];
    const formula = card.transforms[0]!;
    const history = outputs.find((dataset) => dataset.id === formula.id)!;
    const first = outputs.find((dataset) => dataset.id === formula.inputs[0])!;
    const second = outputs.find((dataset) => dataset.id === formula.inputs[1])!;
    expect(history.rows.length).toBeGreaterThan(1);
    expect(history.rows.some((row) => row.values.value?.kind === "value")).toBe(
      true,
    );
    for (const row of history.rows) {
      const lookup = (dataset: TypedDataset) =>
        dataset.rows.find(
          (sample) =>
            JSON.stringify(sample.values.time) ===
            JSON.stringify(row.values.time),
        )?.values.value;
      const numerator = lookup(first);
      const denominator = lookup(second);
      const result =
        numerator?.kind === "value" &&
        denominator?.kind === "value" &&
        Number(denominator.value) > 0
          ? Number(numerator.value) / Number(denominator.value)
          : null;
      expect(row.values.value).toEqual(datasetValue(result));
    }
    expect(await executeDemoBrowserQuery(route + "?configVersion=2")).toEqual(
      detail,
    );
  } finally {
    vi.useRealTimers();
  }
});

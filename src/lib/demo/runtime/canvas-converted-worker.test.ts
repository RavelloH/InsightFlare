// @vitest-environment node
import { expect, it, vi } from "vitest";

import { datasetValue, type TypedDataset } from "@/lib/analytics/dataset";
import { migrateDashboardConfigV1 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CanvasDashboardDetail } from "@/lib/custom-dashboards/contract/resource-v2";
import { legacyDashboards } from "@/lib/custom-dashboards/presets/__tests__/answers";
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

async function privateQuery<T>(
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

async function privateCategory(
  dataset: TypedDataset,
  siteId: string,
  dimension: keyof typeof CATEGORY_DIMENSIONS,
  measure: "views" | "sessions" | "visitors",
) {
  const category = await privateQuery<{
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
    expect(dataset.metadata.categoryShare?.denominator).toBe(
      category.data.totalViews ?? count,
    );
}

it("reads all eleven converted V1 Demo dashboards through the browser Worker card route", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(nowMs);
  try {
    const fixtures = legacyDashboards();
    expect(fixtures).toHaveLength(11);
    const categoryChecks = new Set<string>();
    const represented = new Set<string>();
    let checkedCards = 0;
    let checkedMap = false;
    let checkedKpi = false;
    let checkedFormula = false;
    let checkedTrend = false;
    let checkedKpiHistory = false;
    let checkedTrafficTable = false;
    for (const fixture of fixtures) {
      const created = await executeDemoBrowserQuery(
        "/api/private/dashboards",
        "POST",
        { name: fixture.name, teamId: null, config: fixture.config },
      );
      expect(created.status, fixture.name).toBe(201);
      const route =
        "/api/private/dashboards/" +
        (created.payload as { dashboard: CanvasDashboardDetail }).dashboard.id;
      const detail = await executeDemoBrowserQuery(route + "?configVersion=2");
      expect(detail.status, fixture.name).toBe(200);
      const { dashboard } = detail.payload as {
        dashboard: CanvasDashboardDetail;
      };
      expect(dashboard.storedConfigVersion).toBe(2);
      expect(dashboard.config.cards).toHaveLength(fixture.config.cards.length);
      for (const [index, card] of dashboard.config.cards.entries()) {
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
        // Conversion keeps the cards in their V1 order.
        const v1Type = fixture.config.cards[index]?.visualization.type;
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
            (!categoryChecks.has(dimension) || v1Type === "table")
          ) {
            // Existing private Web query, not #258's narrower public projection.
            await privateCategory(current, siteId, dimension, measure);
            categoryChecks.add(dimension);
            if (v1Type === "table") {
              expect(current.columns.map(({ id }) => id)).toEqual(
                expect.arrayContaining(["views", "visitors", "sessions"]),
              );
              checkedTrafficTable = true;
            }
          }
          if (!checkedMap && query.shape === "geo-series") {
            expect(current.rows, name).not.toEqual([]);
            checkedMap = true;
          }
          if (
            !checkedKpi &&
            query.shape === "scalar" &&
            query.definitionId === "traffic.views"
          ) {
            const currentViews = await privateQuery<{
              data: { views: number };
            }>("overview", siteId, {});
            const reference = data.referenceDatasets.find(
              (dataset) => dataset.id === query.id,
            );
            const referenceViews = await privateQuery<{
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
            // The tile's history is its own time-series query.
            const history = data.datasets.find(
              (dataset) => dataset.id === query.id + "-trend",
            );
            const priorHistory = data.referenceDatasets.find(
              (dataset) => dataset.id === query.id + "-trend",
            );
            if (history?.metadata.grain && priorHistory) {
              const old = await privateQuery<{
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
            const resource = await privateQuery<{
              data: { funnel: { name: string } };
            }>("funnels", siteId, { id: String(query.sourceParams.funnelId) });
            expect(current.metadata.fixedResourceLabel, name).toEqual({
              kind: "funnel",
              name: resource.data.funnel.name,
            });
          }
          if (query.definitionId.startsWith("goal.")) {
            const resource = await privateQuery<{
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
        if (card.visualization.options.trend === "off")
          expect(
            card.queries.some(({ id }) => id.endsWith("-trend")),
            name,
          ).toBe(false);
        for (const transform of card.transforms) {
          const derived = data.datasets.find(
            (dataset) => dataset.id === transform.id,
          );
          expect(derived?.rows, name).not.toEqual([]);
          expect(derived?.metadata.provenance, name).toBe("derived");
          checkedFormula = true;
        }
      }
    }
    expect(checkedCards).toBe(148);
    // Every converted preset but metric-list and radar, which the presets
    // no longer use (the "All card types" showcase still exercises both);
    // V1 rankings read as tables.
    expect(represented.size).toBe(13);
    expect(represented.has("ranking")).toBe(false);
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
      checkedTrafficTable,
    }).toEqual({
      checkedKpi: true,
      checkedMap: true,
      checkedFormula: true,
      checkedTrend: true,
      checkedKpiHistory: true,
      checkedTrafficTable: true,
    });
  } finally {
    vi.useRealTimers();
  }
}, 90_000);

it("computes an A–F tile's history with its formula over real per-bucket goal data", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(nowMs);
  try {
    const fixture = legacyDashboards().find(
      ({ name }) => name === "Conversions",
    )!;
    const route = "/api/private/dashboards/" + fixture.id;
    const detail = await executeDemoBrowserQuery(route + "?configVersion=2");
    // The showcase tile hides its history; the same V1 tile with a
    // sparkline converts with a history read by the same formula.
    const v1 = structuredClone(fixture.config);
    const tile = v1.cards.find((item) =>
      Object.values(item.slots).some(
        (slot) => slot.type?.definitionId === "calculated",
      ),
    )!;
    tile.visualization.options.trend = "sparkline";
    const config = migrateDashboardConfigV1(v1);
    const card = config.cards.find(({ id }) => id === tile.id)!;
    if (card.visualization.mode !== "preset")
      throw new Error("expected converted metric");
    const formula = card.transforms.find(({ id }) => id.endsWith("-trend"))!;
    expect(card.visualization.bindings.trend).toEqual([
      { datasetId: formula.id, fieldId: "value" },
    ]);
    const params = new URLSearchParams({ view: "data", cardId: card.id });
    const read = await executeDemoBrowserQuery(route + "?" + params, "POST", {
      config,
      timeRange,
    });
    expect(read.status).toBe(200);
    const { data } = read.payload as { data: CanvasCardRead };
    expect(data.queriesExecuted).toBeLessThanOrEqual(8);
    const find = (id: string | undefined) =>
      data.datasets.find((dataset) => dataset.id === id)!;
    const history = find(formula.id);
    const first = find(formula.inputs[0]);
    const second = find(formula.inputs[1]);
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

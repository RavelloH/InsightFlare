import { describe, expect, it } from "vitest";

import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
import {
  compileCanvasVisualization,
  getCanvasPreset,
  P3_PRESETS,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { isCanvasUiTestDashboard } from "@/lib/custom-dashboards/demo/canvas-dev-fixtures";
import {
  CANVAS_STRESS_DASHBOARD_ID,
  demoCanvasShowcases,
  isCanvasOptionsDashboard,
  isCanvasSizeProofDashboard,
  isHiddenCanvasShowcase,
} from "@/lib/custom-dashboards/demo/canvas-showcases";
import { handleDemoDashboards } from "@/lib/custom-dashboards/demo/store";
import { readDemoCanvasCardData } from "@/lib/demo/runtime/canvas-card-data";

const SPAN = {
  cube: [1, 1],
  fat: [2, 1],
  tall: [1, 2],
  bigCube: [2, 2],
} as const;

/** Empty cells left by first-fit placement on the six-column grid. */
function emptyCells(
  items: readonly { readonly size: keyof typeof SPAN }[],
): number {
  const grid: boolean[][] = [];
  const free = (row: number, col: number, w: number, h: number) =>
    col + w <= 6 &&
    Array.from({ length: h }).every((_, y) =>
      Array.from({ length: w }).every((_, x) => !grid[row + y]?.[col + x]),
    );
  for (const { size } of items) {
    const [w, h] = SPAN[size];
    let placed = false;
    for (let row = 0; !placed; row++)
      for (let col = 0; col < 6 && !placed; col++)
        if (free(row, col, w, h)) {
          for (let y = 0; y < h; y++)
            for (let x = 0; x < w; x++) (grid[row + y] ??= [])[col + x] = true;
          placed = true;
        }
  }
  return grid.reduce(
    (sum, row) =>
      sum + Array.from({ length: 6 }).filter((_, x) => !row[x]).length,
    0,
  );
}

describe("registry-backed Canvas showcase", () => {
  it("gives every preset a dedicated UI test page with its sizes and data states", async () => {
    const dashboards = demoCanvasShowcases().filter(({ name }) =>
      isCanvasUiTestDashboard(name),
    );
    expect(new Set(dashboards.map(({ id }) => id)).size).toBe(
      dashboards.length,
    );
    for (const { config } of dashboards) {
      const presetIds = config.cards.map((card) =>
        card.visualization.mode === "preset"
          ? card.visualization.presetId
          : null,
      );
      expect(new Set(presetIds).size).toBe(1);
      expect(config.cards.length).toBeLessThanOrEqual(DASHBOARD_LIMITS.cards);
    }
    for (const { id, allowedSizes } of P3_PRESETS) {
      const pages = dashboards.filter(({ config }) =>
        config.cards.some(
          ({ visualization }) =>
            visualization.mode === "preset" && visualization.presetId === id,
        ),
      );
      expect(pages.length, id).toBeGreaterThan(0);
      expect(
        new Set(
          pages.flatMap(({ config }) =>
            config.layout.items.map(({ size }) => size),
          ),
        ),
        id,
      ).toEqual(new Set(allowedSizes));
      if (["metric", "metric-list", "gauge", "text"].includes(id)) continue;
      const primary = pages[0]!.config;
      for (const size of allowedSizes) {
        expect(
          primary.layout.items.some(
            (item) => item.size === size && item.cardId === `ui-empty-${size}`,
          ),
          id,
        ).toBe(true);
      }
    }
    const retention = dashboards.find(({ name }) => name === "UI 测试 · 留存")!;
    const card = retention.config.cards.find(
      ({ id }) => id === "ui-empty-bigCube",
    )!;
    const result = await readDemoCanvasCardData({
      config: retention.config,
      card,
      nowMs: Date.UTC(2026, 11, 16, 19),
    });
    expect(result.status).toBe("ok");
    expect(result.datasets).toHaveLength(1);
    expect(result.datasets[0]?.rows).toEqual([]);
  });

  it("registers 47 real Demo presets and every legal size in isolated QA resources", () => {
    const showcase = demoCanvasShowcases();
    const visible = showcase.filter(({ id }) => !isHiddenCanvasShowcase(id));
    const normal = visible.filter(
      // The UI test pages repeat every preset.
      ({ id, name }) =>
        !isCanvasOptionsDashboard(id) && !isCanvasUiTestDashboard(name),
    );
    const options = showcase.filter(({ id }) => isCanvasOptionsDashboard(id));
    const matrix = showcase.filter(({ id }) => isCanvasSizeProofDashboard(id));
    expect(visible.filter(({ name }) => isCanvasUiTestDashboard(name))).toEqual(
      [],
    );
    expect(visible.filter(({ name }) => name === "Showcase")).toHaveLength(1);
    const stress = showcase.find(
      ({ id }) => id === CANVAS_STRESS_DASHBOARD_ID,
    )!;
    expect(stress.config.cards).toHaveLength(47);
    expect(
      new TextEncoder().encode(JSON.stringify(stress.config)).byteLength,
    ).toBeLessThanOrEqual(256 * 1024);
    expect(
      [
        ...new Set(
          normal.flatMap(({ config }) =>
            config.cards.map(({ visualization }) =>
              visualization.mode === "preset" ? visualization.presetId : "",
            ),
          ),
        ),
      ].sort(),
    ).toEqual(P3_PRESETS.map(({ id }) => id).sort());
    expect(
      matrix.flatMap(({ config }) => config.cards.map(({ id }) => id)).sort(),
    ).toEqual(
      P3_PRESETS.flatMap(({ id, allowedSizes }) =>
        allowedSizes.map((size) => id + "--" + size),
      ).sort(),
    );
    const optionIds = options.flatMap(({ config }) =>
      config.cards.map(({ id }) => id),
    );
    expect(new Set(optionIds).size).toBe(optionIds.length);
    expect(optionIds.filter((id) => id.includes("--")).sort()).toEqual(
      P3_PRESETS.flatMap(({ id, allowedSizes }) =>
        allowedSizes.map((size) => id + "--" + size),
      ).sort(),
    );
    for (const id of optionIds.filter((id) => !id.includes("--")))
      expect(getCanvasPreset(id.split("_")[0]!)).toBeDefined();
    for (const { config, name } of visible) {
      expect(config.cards.length).toBeLessThanOrEqual(DASHBOARD_LIMITS.cards);
      // The UI test pages are not laid out to fill their rows.
      if (!isCanvasUiTestDashboard(name))
        expect(emptyCells(config.layout.items)).toBe(0);
    }
    for (const { config } of showcase)
      for (const { cardId, size } of config.layout.items) {
        const card = config.cards.find(({ id }) => id === cardId)!;
        expect(compileCanvasVisualization(card.visualization, size).ok).toBe(
          true,
        );
      }
    const list = handleDemoDashboards({
      method: "GET",
      teamId: null,
      body: undefined,
    });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({
      items: expect.arrayContaining(
        visible.map(({ id }) => expect.objectContaining({ id })),
      ),
    });
    const qa = matrix[0]!;
    const qaDetail = handleDemoDashboards({
      method: "GET",
      dashboardId: qa.id,
      teamId: null,
      body: undefined,
    });
    expect(qaDetail.body).toMatchObject({
      dashboard: { id: qa.id, configVersion: 2 },
    });
  });

  it("executes each default preset against fixture analytics rather than sample chart values", async () => {
    const nowMs = Date.UTC(2026, 11, 16, 19, 0);
    const problems: string[] = [];
    for (const { config, id, name } of demoCanvasShowcases())
      // The UI test pages break cards on purpose.
      if (!isHiddenCanvasShowcase(id) && !isCanvasUiTestDashboard(name))
        for (const card of config.cards) {
          const result = await readDemoCanvasCardData({ config, card, nowMs });
          const presetId =
            card.visualization.mode === "preset"
              ? card.visualization.presetId
              : card.id;
          if (presetId === "text") {
            expect(result.status).toBe("not_applicable");
            continue;
          }
          if (result.status !== "ok")
            problems.push(
              card.id +
                ": " +
                result.status +
                " " +
                result.queries
                  .filter((query) => query.status === "error")
                  .map((item) => item.code)
                  .join(",") +
                " " +
                result.transformIssues.map(({ issue }) => issue.code).join(","),
            );
          if (
            !result.datasets.some((set) =>
              set.kind === "table" ? set.rows.length > 0 : true,
            )
          )
            problems.push(card.id + ": no observed rows");
          const preset = getCanvasPreset(presetId)!;
          if (card.visualization.mode === "preset") {
            for (const refs of Object.values(card.visualization.bindings))
              for (const ref of refs) {
                const dataset = result.datasets.find(
                  (set) => set.id === ref.datasetId,
                );
                if (
                  !dataset?.columns.some((column) => column.id === ref.fieldId)
                )
                  problems.push(
                    card.id +
                      ": unresolved " +
                      ref.datasetId +
                      "/" +
                      ref.fieldId,
                  );
              }
          }
          expect(preset).toBeDefined();
        }
    expect(problems).toEqual([]);
  }, 90_000);
});

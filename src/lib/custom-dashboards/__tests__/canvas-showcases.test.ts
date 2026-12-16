import { describe, expect, it } from "vitest";

import {
  compileCanvasVisualization,
  getCanvasPreset,
  P3_PRESETS,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  CANVAS_STRESS_DASHBOARD_ID,
  demoCanvasShowcases,
  isCanvasSizeProofDashboard,
  isHiddenCanvasShowcase,
} from "@/lib/custom-dashboards/demo/canvas-showcases";
import { handleDemoDashboards } from "@/lib/custom-dashboards/demo/store";
import { readDemoCanvasCardData } from "@/lib/demo/runtime/canvas-card-data";

describe("registry-backed Canvas showcase", () => {
  it("registers 48 real Demo presets and every legal size in isolated QA resources", () => {
    const showcase = demoCanvasShowcases();
    const normal = showcase.filter(({ id }) => !isHiddenCanvasShowcase(id));
    const matrix = showcase.filter(({ id }) => isCanvasSizeProofDashboard(id));
    const stress = showcase.find(
      ({ id }) => id === CANVAS_STRESS_DASHBOARD_ID,
    )!;
    expect(stress.config.cards).toHaveLength(48);
    expect(
      new TextEncoder().encode(JSON.stringify(stress.config)).byteLength,
    ).toBeLessThanOrEqual(256 * 1024);
    expect(
      normal.flatMap(({ config }) => config.cards.map(({ id }) => id)).sort(),
    ).toEqual(P3_PRESETS.map(({ id }) => id).sort());
    expect(
      matrix.flatMap(({ config }) => config.cards.map(({ id }) => id)).sort(),
    ).toEqual(
      P3_PRESETS.flatMap(({ id, allowedSizes }) =>
        allowedSizes.map((size) => id + "--" + size),
      ).sort(),
    );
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
        normal.map(({ id }) => expect.objectContaining({ id })),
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
    for (const { config, id } of demoCanvasShowcases())
      if (!isHiddenCanvasShowcase(id))
        for (const card of config.cards) {
          const result = await readDemoCanvasCardData({ config, card, nowMs });
          if (card.id === "text") {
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
          const preset = getCanvasPreset(card.id)!;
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

import { describe, expect, it } from "vitest";

import { canvasReadyStatus } from "@/components/dashboard/custom-dashboards/canvas-render";
import { buildCanvasViewModel } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { isCanvasUiTestDashboard } from "@/lib/custom-dashboards/demo/canvas-dev-fixtures";
import { demoCanvasShowcases } from "@/lib/custom-dashboards/demo/canvas-showcases";
import { readDemoCanvasCardData } from "@/lib/demo/runtime/canvas-card-data";

const NOW_MS = Date.UTC(2026, 11, 16, 19, 0);
const PRESETS = ["pie", "treemap", "gauge", "bullet", "progress"];

/** The same card reading an event that is never recorded. */
function withoutEvents(card: DashboardCardV2): DashboardCardV2 {
  return {
    ...card,
    queries: card.queries.map((query) =>
      query.kind === "explore" && "eventTargets" in query.definition
        ? {
            ...query,
            definition: {
              ...query.definition,
              eventTargets: ["custom:test-never-recorded"],
            },
          }
        : query,
    ),
  };
}

async function status(presetId: string, empty: boolean) {
  // The gallery reads visits, which withoutEvents cannot empty.
  for (const { config, name } of demoCanvasShowcases().slice(1)) {
    if (isCanvasUiTestDashboard(name)) continue;
    const found = config.cards.find(
      ({ visualization }) =>
        visualization.mode === "preset" && visualization.presetId === presetId,
    );
    if (!found) continue;
    const card = empty ? withoutEvents(found) : found;
    const { datasets } = await readDemoCanvasCardData({
      config,
      card,
      nowMs: NOW_MS,
    });
    const model = buildCanvasViewModel(
      card.visualization,
      datasets,
      [],
      "cube",
    );
    return canvasReadyStatus(model, datasets);
  }
  throw Error("No showcase card uses " + presetId);
}

describe("canvas empty state", () => {
  it.each(PRESETS)(
    "shows the shared no-data notice for an empty %s",
    async (presetId) => {
      expect(await status(presetId, true)).toBe("empty");
    },
  );

  it.each(PRESETS)("still draws a %s that has data", async (presetId) => {
    expect(await status(presetId, false)).toBe("ready");
  });
});

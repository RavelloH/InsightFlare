import { describe, expect, it } from "vitest";

import {
  getCanvasPreset,
  P3_PRESETS,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { CARD_PRESETS } from "@/lib/custom-dashboards/presets/cards";
import { instantiateCardPreset } from "@/lib/custom-dashboards/presets/instantiate";

import { presetAnswers } from "./answers";

const names = { title: "Preset", source: () => "Site" };

describe("card presets", () => {
  it("draws every chart type in some scenario, under ids of its own", () => {
    expect(new Set(CARD_PRESETS.map(({ chart }) => chart))).toEqual(
      new Set(P3_PRESETS.map(({ id }) => id)),
    );
    const ids = CARD_PRESETS.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(CARD_PRESETS.map((preset) => [preset.id, preset] as const))(
    "%s builds a valid card for every answer and size it offers",
    (_, preset) => {
      const combinations = presetAnswers(preset);
      expect(combinations.length).toBeGreaterThan(0);
      const { allowedSizes } = getCanvasPreset(preset.chart)!;
      expect(allowedSizes).toContain(preset.size);
      for (const values of combinations)
        for (const size of allowedSizes) {
          const result = instantiateCardPreset(preset, values, names, size);
          expect(result, JSON.stringify([size, values])).toMatchObject({
            ok: true,
            size,
            card: { visualization: { presetId: preset.chart } },
          });
        }
    },
  );
});

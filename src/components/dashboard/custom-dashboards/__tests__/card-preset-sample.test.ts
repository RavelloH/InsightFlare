import { describe, expect, it } from "vitest";

import { canvasReadyStatus } from "@/components/dashboard/custom-dashboards/canvas-render";
import { buildCanvasViewModel } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import { presetAnswers } from "@/lib/custom-dashboards/presets/__tests__/answers";
import { CARD_PRESETS } from "@/lib/custom-dashboards/presets/cards";
import { instantiateCardPreset } from "@/lib/custom-dashboards/presets/instantiate";
import { sampleCardData } from "@/lib/custom-dashboards/presets/sample";

describe("card preset samples", () => {
  it.each(CARD_PRESETS.map((preset) => [preset.id, preset] as const))(
    "%s draws made-up figures that say so",
    (id, preset) => {
      for (const values of presetAnswers(preset)) {
        const built = instantiateCardPreset(preset, values, { title: id });
        if (!built.ok) throw new Error(JSON.stringify(built.issues));
        const sample = sampleCardData(built.card);
        const at = JSON.stringify(values);
        expect(sample.issues, at).toEqual([]);
        expect(sampleCardData(built.card), at).toEqual(sample);
        const model = buildCanvasViewModel(
          built.card.visualization,
          sample.datasets,
          sample.reference,
          built.size,
        );
        expect(model.issues, at).toEqual([]);
        expect(canvasReadyStatus(model, sample.datasets), at).toBe("ready");
        // A note reads nothing, so there is nothing to call made up.
        expect(model.mock, at).toBe(id !== "note");
      }
    },
  );
});

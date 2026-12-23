import { describe, expect, it } from "vitest";

import {
  canvasFunnelStepLabel,
  canvasFunnelSteps,
} from "@/components/dashboard/custom-dashboards/canvas-funnel-steps";
import { funnelStepLabel } from "@/components/dashboard/site-pages/funnels/funnel-visualization";
import type { FunnelDataset } from "@/lib/analytics/dataset";
import { getMessages } from "@/lib/i18n/messages";

function step(
  index: number,
  extra: Partial<FunnelDataset["business"]["steps"][number]> = {},
): FunnelDataset["business"]["steps"][number] {
  return {
    stepId: `step-${index}`,
    index,
    progression: {
      count: 100 - index * 10,
      conversionRate: 1 - index / 10,
      stepConversionRate: 0.9,
      dropOffCount: index === 0 ? 0 : 10,
      dropOffRate: index === 0 ? 0 : 0.1,
    },
    ...extra,
  };
}

describe("canvas funnel step labels", () => {
  it("keeps the name the funnel owner gave a step", () => {
    expect(
      canvasFunnelStepLabel(
        step(0, { label: "  Pricing  ", filterDsl: 'page.path eq "/x"' }),
        getMessages("en"),
      ),
    ).toBe("Pricing");
  });

  it.each(["en", "zh", "zh-tw", "ja"] as const)(
    "describes an unnamed step from its rule like the funnel page (%s)",
    (locale) => {
      const messages = getMessages(locale);
      const filterDsl = 'page.path eq "/pricing"';
      const label = canvasFunnelStepLabel(step(0, { filterDsl }), messages);
      expect(label).toBe(
        funnelStepLabel({ id: "step-0", filterDsl }, messages),
      );
      expect(label).toContain("/pricing");
      expect(label).not.toBe(filterDsl);
      expect(label).not.toBe("1");
    },
  );

  it("falls back to the raw rule, then to the position", () => {
    const messages = getMessages("en");
    expect(
      canvasFunnelStepLabel(step(1, { filterDsl: "not a rule (" }), messages),
    ).toBe("not a rule (");
    expect(canvasFunnelStepLabel(step(2), messages)).toBe("3");
  });

  it("maps every step with its metrics", () => {
    const dataset = {
      business: {
        progressionScope: "session",
        steps: [
          step(0, { filterDsl: 'event.name eq "signup_started"' }),
          step(1, { label: "Done" }),
        ],
        summary: {
          totalProgressions: 100,
          convertedProgressions: 90,
          overallConversionRate: 0.9,
          largestDropOffStepIndex: 1,
        },
      },
    } as unknown as FunnelDataset;
    const steps = canvasFunnelSteps(dataset, getMessages("en"));
    expect(steps.map(({ id }) => id)).toEqual(["step-0", "step-1"]);
    expect(steps[0]?.label).toContain("signup_started");
    expect(steps[1]).toMatchObject({
      label: "Done",
      metrics: { conversionRate: 0.9, dropOffRate: 0.1 },
    });
  });
});

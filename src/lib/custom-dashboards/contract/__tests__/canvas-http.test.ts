import { describe, expect, it } from "vitest";

import { canvasSavedCardRequest } from "@/lib/custom-dashboards/contract/canvas-http";
import { parseCanvasCardSelection } from "@/lib/custom-dashboards/contract/resource-v2";
import { previousComparisonWindow } from "@/lib/dashboard/comparison-query";

describe("authorized Canvas comparison wire", () => {
  it("keeps an unset header reference out of the prefetch identity", () => {
    expect(
      canvasSavedCardRequest("a/b", "card", {
        comparison: "previous",
        filterDsl: "",
      }),
    ).toEqual({
      path: "/api/private/dashboards/a%2Fb",
      params: {
        configVersion: "2",
        view: "data",
        cardId: "card",
        comparison: "previous",
        filterDsl: "",
      },
    });
  });

  it("preserves the canonical alternate filter as distinct request identity without client reference timestamps", () => {
    const base = {
      comparison: "off",
      filterDsl: 'geo.country eq "US"',
    } as const;
    const filterDsl = 'page.path eq "/ref?kind=a&source=dashboard"';
    const withReference = canvasSavedCardRequest("abc", "card", {
      ...base,
      reference: { mode: "same", filterDsl },
    });
    expect(JSON.parse(withReference.params.reference!)).toEqual({
      mode: "same",
      filterDsl,
    });
    expect(withReference.params.filterDsl).toBe(base.filterDsl);
    expect(
      canvasSavedCardRequest("abc", "card", {
        ...base,
        reference: { mode: "previous" },
      }).params.reference,
    ).toBe('{"mode":"previous"}');
  });

  it("carries the selected grain in the saved read identity and rejects malformed or duplicate values", () => {
    const minute = canvasSavedCardRequest("abc", "card", {
      interval: "minute",
    });
    const hour = canvasSavedCardRequest("abc", "card", { interval: "hour" });
    expect(minute.params).not.toEqual(hour.params);
    expect(
      parseCanvasCardSelection(new URLSearchParams(minute.params))?.interval,
    ).toBe("minute");
    expect(
      parseCanvasCardSelection(
        new URLSearchParams("interval=day&interval=month"),
      ),
    ).toBeNull();
    expect(
      parseCanvasCardSelection(new URLSearchParams("interval=decade")),
    ).toBeNull();
  });

  it("uses the existing explicit previous-window boundary", () => {
    expect(
      previousComparisonWindow({
        preset: "custom",
        from: 10_000,
        to: 11_000,
        interval: "minute",
        timeZone: "UTC",
      }),
    ).toEqual({
      preset: "custom",
      from: 8_999,
      to: 9_999,
      interval: "minute",
      timeZone: "UTC",
    });
  });
});

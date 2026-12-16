import { describe, expect, it } from "vitest";

import {
  canvasSelectionFilter,
  type CanvasSelectionPolicy,
  withoutCanvasTimeBrush,
} from "@/lib/custom-dashboards/query/canvas-selection";
import {
  analyticsFilterRegistry,
  formatFilterDsl,
  normalizeFilterDocument,
  parseFilterDsl,
} from "@/lib/filter-contract";

const policy: CanvasSelectionPolicy = {
  factSource: "visit",
  inherited: true,
  authorized: true,
  realFactCoordinates: true,
};
const country = {
  kind: "category",
  field: { kind: "field", id: "geo.country" },
  value: { kind: "value", value: "US" },
} as const;

describe("Canvas selection scopes", () => {
  it("makes a temporary inherited predicate on a real typed category, keeping existing filters", () => {
    const base = parseFilterDsl(
      'client.deviceType eq "desktop"',
      analyticsFilterRegistry,
    );
    const selection = canvasSelectionFilter(country, policy, base);
    expect(selection).toMatchObject({
      lifetime: "temporary",
      scope: "canvas-inherited",
    });
    expect(selection && formatFilterDsl(selection.filter)).toContain(
      'geo.country eq "us"',
    );
    expect(selection && formatFilterDsl(selection.filter)).toContain(
      'client.deviceType eq "desktop"',
    );
  });

  it("preserves half-open Visit and Event fact time bounds", () => {
    for (const source of ["visit", "event"] as const) {
      const selected = canvasSelectionFilter(
        {
          kind: "range",
          field: { kind: "time", factSource: source },
          lower: 1735689600000,
          upper: 1735776000000,
        },
        { ...policy, factSource: source },
      );
      expect(selected && formatFilterDsl(selected.filter)).toBe(
        `time(${source === "visit" ? "PAGE" : "EVENT"}) gte "2025-01-01T00:00:00.000Z" AND time(${source === "visit" ? "PAGE" : "EVENT"}) lt "2025-01-02T00:00:00.000Z"`,
      );
    }
  });

  it("replaces the previous transient brush without disturbing an authored filter group", () => {
    const base = parseFilterDsl(
      'client.deviceType eq "desktop" OR geo.country eq "US"',
      analyticsFilterRegistry,
    );
    const earlier = canvasSelectionFilter(
      {
        kind: "range",
        field: { kind: "time", factSource: "event" },
        lower: Date.UTC(2025, 0, 1),
        upper: Date.UTC(2025, 0, 2),
      },
      { ...policy, factSource: "event" },
      base,
    );
    const later = canvasSelectionFilter(
      {
        kind: "range",
        field: { kind: "time", factSource: "visit" },
        lower: Date.UTC(2025, 0, 3),
        upper: Date.UTC(2025, 0, 4),
      },
      policy,
      earlier!.filter,
    );
    const durable = withoutCanvasTimeBrush(later!.filter);
    expect(formatFilterDsl(durable)).toBe(
      formatFilterDsl(normalizeFilterDocument(base, analyticsFilterRegistry)),
    );
    expect(withoutCanvasTimeBrush(base)).toBe(base);
    const dsl = formatFilterDsl(later!.filter);
    expect(dsl).toContain(
      '(client.deviceType eq "desktop" OR geo.country eq "us")',
    );
    expect(dsl).not.toContain("time(EVENT)");
    expect(dsl).toContain(
      'time(PAGE) gte "2025-01-03T00:00:00.000Z" AND time(PAGE) lt "2025-01-04T00:00:00.000Z"',
    );
  });

  it("rejects absent, synthetic, approximate and unauthorized selections", () => {
    for (const rejection of [
      { inherited: false },
      { authorized: false },
      { approximate: true },
      { synthetic: true },
      { partial: true },
      { realFactCoordinates: false },
    ])
      expect(
        canvasSelectionFilter(country, { ...policy, ...rejection }),
      ).toBeNull();
    expect(
      canvasSelectionFilter({ ...country, value: { kind: "missing" } }, policy),
    ).toBeNull();
    expect(
      canvasSelectionFilter({ ...country, value: { kind: "null" } }, policy),
    ).toBeNull();
  });

  it("does not convert total/derived metrics or an untagged event name into a fact constraint", () => {
    const event = {
      ...country,
      field: { kind: "field" as const, id: "event.key" },
      value: { kind: "value" as const, value: "custom:analytics-model-run" },
    };
    expect(canvasSelectionFilter(event, policy)).toBeNull();
    expect(
      canvasSelectionFilter(event, { ...policy, factSource: "event" }),
    ).not.toBeNull();
    expect(
      canvasSelectionFilter(
        { ...event, value: { kind: "value", value: "analytics-model-run" } },
        { ...policy, factSource: "event" },
      ),
    ).toBeNull();
    expect(
      canvasSelectionFilter(
        { ...country, field: { kind: "field", id: "formula.total" } },
        policy,
      ),
    ).toBeNull();
  });
});

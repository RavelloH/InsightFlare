import { describe, expect, it } from "vitest";

import { EventExploreParamsSchema } from "@/lib/edge/analytics/contract/operations/events";

const amount = { kind: "property", path: "/amountMinor", valueType: "number" };
const score = { kind: "property", path: "/score", valueType: "number" };
const currency = {
  id: "currency",
  field: { kind: "property", path: "/currency", valueType: "string" },
};
const count = { id: "n", operation: "count", entity: "event" };
const purchases = [{ system: true, name: "@purchase" }];
const paths = (query: object) => {
  const parsed = EventExploreParamsSchema.safeParse({
    measures: [count],
    ...query,
  });
  return parsed.success
    ? []
    : [...new Set(parsed.error.issues.map(({ path }) => path.join(".")))];
};

describe("Event Explore query contract", () => {
  it("points at the part of a query that contradicts another", () => {
    expect(paths({})).toEqual([]);
    expect(paths({ measures: [count, count] })).toContain("measures");
    expect(paths({ sort: { id: "typo", direction: "asc" } })).toEqual([
      "sort.id",
    ]);
    expect(paths({ interval: "day" })).toEqual(["interval"]);
    expect(
      paths({
        dimensions: [
          { id: "at", field: { kind: "event", field: "occurredAt" } },
        ],
      }),
    ).toEqual(["interval"]);
    expect(
      paths({
        page: { cursor: "next" },
        comparison: {
          referenceTimeRange: {
            from: "2026-12-01T00:00:00Z",
            to: "2026-12-02T00:00:00Z",
            timeZone: "UTC",
          },
        },
      }),
    ).toEqual(["page.cursor"]);
  });

  it("keeps event facts out of queries whose rows are visits", () => {
    const visit = { id: "n", operation: "count", entity: "visit" };
    expect(paths({ grain: "visit", measures: [visit] })).toEqual([]);
    expect(paths({ grain: "visit" })).toEqual(["measures"]);
    expect(
      paths({ grain: "visit", measures: [visit], dimensions: [currency] }),
    ).toEqual(["dimensions"]);
    expect(
      paths({
        grain: "visit",
        measures: [visit],
        statistics: [{ id: "spread", operation: "range", field: score }],
      }),
    ).toEqual(["statistics"]);
  });

  it("adds minor-unit amounts only within one currency and never averages them", () => {
    const total = { id: "total", operation: "sum", field: amount };
    const known = { eventTargets: purchases, dimensions: [currency] };
    expect(paths({ measures: [total], ...known })).toEqual([]);
    expect(paths({ measures: [total] })).toEqual(["dimensions"]);
    expect(
      paths({ measures: [{ ...total, operation: "avg" }], ...known }),
    ).toEqual(["measures"]);
    const spread = (operation: string) => [
      { id: "spread", operation, field: amount },
    ];
    expect(paths({ statistics: spread("range"), ...known })).toEqual([]);
    expect(paths({ statistics: spread("median"), ...known })).toEqual([
      "statistics",
    ]);
    expect(
      paths({
        ...known,
        statistics: spread("range"),
        statisticRollup: { entity: "visitor", operation: "avg" },
      }),
    ).toContain("statisticRollup");
    expect(
      paths({ statisticRollup: { entity: "visitor", operation: "sum" } }),
    ).toContain("statisticRollup");
  });
});

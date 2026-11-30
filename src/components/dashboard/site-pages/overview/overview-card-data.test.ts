import { describe, expect, it } from "vitest";

import { mergeOverviewDimensionDeltaRows } from "./overview-card-data";

describe("overview fixed-cut table overlay", () => {
  const a = { label: "/a", filterValue: "/a", views: 10, visitors: 4 };
  const b = { label: "/b", filterValue: "/b", views: 3, visitors: 2 };
  const delta = [
    { ...b, views: 15, visitors: 0 },
    { label: "/new", filterValue: "/new", views: 20, visitors: Number.NaN },
  ];
  it("preserves the historical visitor metric and only updates known candidates until complete", () => {
    expect(mergeOverviewDimensionDeltaRows([a, b], delta, false)).toEqual([
      a,
      { ...b, views: 18 },
    ]);
    const complete = mergeOverviewDimensionDeltaRows([a, b], delta, true);
    expect(complete).toEqual([
      a,
      { ...b, views: 18 },
      { ...delta[1], visitors: Number.NaN },
    ]);
    expect(b.views).toBe(3);
    expect(mergeOverviewDimensionDeltaRows([a, b], delta, false)[1].views).toBe(
      18,
    );
  });
  it("adds only report-novel visitors to existing rows and hot visitors to new rows", () => {
    const additions = [
      { ...b, views: 5, visitors: 4, liveVisitorDelta: 1 },
      {
        label: "/new",
        filterValue: "/new",
        views: 5,
        visitors: 3,
        liveVisitorDelta: 1,
      },
    ];
    const merged = mergeOverviewDimensionDeltaRows([a, b], additions, true);
    expect(merged.map((row) => [row.label, row.views, row.visitors])).toEqual([
      ["/a", 10, 4],
      ["/b", 8, 3],
      ["/new", 5, 3],
    ]);
    expect(
      mergeOverviewDimensionDeltaRows([a, b], additions, false),
    ).toHaveLength(2);
  });
  it("moves signed session contributions without fabricating unseen historical rows", () => {
    const snapshot: Array<typeof a & { liveSessionDelta?: number }> = [
      { ...a, views: 1, visitors: 1 },
      b,
    ];
    const delta = [
      { ...a, views: 0, liveSessionDelta: -1 },
      {
        label: "/new",
        filterValue: "/new",
        views: 1,
        visitors: Number.NaN,
        liveSessionDelta: 1,
      },
    ];
    expect(mergeOverviewDimensionDeltaRows(snapshot, delta, false)).toEqual([
      b,
    ]);
    expect(mergeOverviewDimensionDeltaRows(snapshot, delta, true)).toEqual([
      b,
      delta[1],
    ]);
    expect(
      mergeOverviewDimensionDeltaRows(
        snapshot,
        [{ ...a, liveSessionDelta: -2 }],
        true,
      ),
    ).toBe(snapshot);
    expect(
      mergeOverviewDimensionDeltaRows(
        snapshot,
        [{ ...delta[1], liveSessionDelta: -1 }],
        true,
      ),
    ).toBe(snapshot);
  });
  it("refuses ambiguous normalized keys instead of counting an addition twice", () => {
    const source = [a, { ...a, label: "alias" }];
    expect(
      mergeOverviewDimensionDeltaRows(source, [{ ...a, views: 2 }], true),
    ).toBe(source);
  });
});

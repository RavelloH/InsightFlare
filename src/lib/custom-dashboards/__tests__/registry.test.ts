import { describe, expect, it } from "vitest";

import {
  changeTone,
  dataDefinition,
  definitionsForShape,
  isFlatChange,
} from "@/lib/custom-dashboards/contract/definitions";
import {
  isCardSize,
  isLayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  categoryMeasure,
  categoryRequestsComparison,
  categoryShareBasis,
  categorySlices,
  dimensionsFor,
  isCategoryDimension,
  isTeamSiteDimension,
  projectCategory,
} from "@/lib/custom-dashboards/query/category";
import {
  isTrafficDefinition,
  projectTraffic,
} from "@/lib/custom-dashboards/query/traffic";

describe("data registry", () => {
  it("lists definitions per shape and source kind", () => {
    const ids = (
      shape: Parameters<typeof definitionsForShape>[0],
      source?: "site" | "team" | "sites",
    ) => definitionsForShape(shape, source).map((definition) => definition.id);
    expect(ids("scalar")).toEqual(
      expect.arrayContaining(["traffic.views", "event.count", "calculated"]),
    );
    expect(ids("time-series", "team")).toEqual([
      "traffic.visitors",
      "traffic.views",
    ]);
    expect(ids("scalar", "team")).toContain("traffic.bounce-rate");
    expect(ids("scalar", "team")).not.toContain("event.count");
    expect(ids("time-series", "sites")).toContain("traffic.sessions");
    expect(ids("matrix")).toEqual(["traffic.views", "traffic.sessions"]);
    expect(ids("ordered-steps")).toEqual(["funnel.steps"]);
    expect(dataDefinition("traffic.views")?.polarity).toBe("higher-better");
    expect(dataDefinition("performance.lcp")?.polarity).toBe("lower-better");
    expect(dataDefinition("toString")).toBeUndefined();
    expect(dataDefinition("performance.inp")?.unit).toBe("latency-ms");
  });

  it("treats changes shown as 0.0% as flat", () => {
    expect(isFlatChange(0.0004)).toBe(true);
    expect(isFlatChange(-0.0004)).toBe(true);
    expect(isFlatChange(0.0006)).toBe(false);
    expect(changeTone(-0.0004, "higher-better")).toBe("neutral");
    expect(changeTone(-0.01, "higher-better")).toBe("negative");
    expect(changeTone(-0.01, "lower-better")).toBe("positive");
  });

  it("guards sizes and column counts", () => {
    expect(isCardSize("bigCube")).toBe(true);
    expect(isCardSize("huge")).toBe(false);
    expect(isCardSize(1)).toBe(false);
    expect(isLayoutColumnCount(6)).toBe(true);
    expect(isLayoutColumnCount(3)).toBe(false);
    expect(isLayoutColumnCount("4")).toBe(false);
  });
});

describe("category data", () => {
  it("offers dimensions that match the measure", () => {
    expect(dimensionsFor("event.count")).toEqual(["event.name"]);
    expect(dimensionsFor("traffic.views")).toContain("client.browser");
    expect(dimensionsFor("traffic.views")).not.toContain("event.name");
    expect(dimensionsFor("traffic.bounce-rate")).toEqual([]);
    // A team source only breaks down by member site.
    expect(dimensionsFor("traffic.views", "team")).toEqual(["site"]);
    expect(dimensionsFor("event.count", "team")).toEqual([]);
    expect(dimensionsFor("traffic.bounce-rate", "team")).toEqual([]);
    expect(isTeamSiteDimension("site")).toBe(true);
    expect(isTeamSiteDimension("page.path")).toBe(false);
    expect(isCategoryDimension("geo.country")).toBe(true);
    expect(isCategoryDimension("constructor")).toBe(false);
    expect(isCategoryDimension(3)).toBe(false);
    expect(categoryMeasure("event.count")).toBe("views");
    expect(categoryMeasure("goal.total")).toBeUndefined();
    // The private contract serves event breakdowns only with a reference.
    expect(categoryRequestsComparison("event.name")).toBe(true);
    expect(categoryRequestsComparison("client.browser")).toBe(false);
  });

  it("distinguishes returned category counts from a complete site total", () => {
    expect(
      categoryShareBasis({
        dimension: "client.browser",
        items: [],
        truncated: false,
      }),
    ).toBe("returned-counts");
    expect(
      categoryShareBasis({ dimension: "site", items: [], truncated: true }),
    ).toBe("returned-counts");
    expect(
      categoryShareBasis({ dimension: "site", items: [], truncated: false }),
    ).toBe("site-total");
  });

  it("uses full filtered view totals without inventing a visitor partition", () => {
    const rows = [
      { key: "a", label: "A", views: 40, sessions: 20, visitors: 10 },
      { key: "b", label: "B", views: 20, sessions: 10, visitors: 5 },
    ];
    const full = projectCategory(
      "client.browser",
      "traffic.views",
      rows,
      true,
      100,
    );
    expect(categoryShareBasis(full)).toBe("all-views");
    expect(
      categorySlices(full, 1, "Other").map(({ value, share, synthetic }) => ({
        value,
        share,
        synthetic,
      })),
    ).toEqual([
      { value: 40, share: 0.4, synthetic: false },
      { value: 60, share: 0.6, synthetic: true },
    ]);
    const visitors = projectCategory(
      "client.browser",
      "traffic.visitors",
      rows,
      true,
      100,
    );
    expect(categoryShareBasis(visitors)).toBe("returned-counts");
    expect(categorySlices(visitors, 1, "Other")[0]?.share).toBe(10 / 15);
    expect(
      categoryShareBasis(
        projectCategory("page.entry", "traffic.views", rows, true, 100),
      ),
    ).toBe("returned-counts");
    expect(
      categoryShareBasis(
        projectCategory("client.browser", "traffic.views", rows, true, 50),
      ),
    ).toBe("returned-counts");
    expect(dimensionsFor("traffic.sessions")).not.toContain("source.link");
  });

  it("projects rows by stable key with the chosen measure", () => {
    const row = (
      key: string | undefined,
      value: string | undefined,
      label: string,
    ) => ({
      key,
      value,
      label,
      views: 10,
      sessions: 5,
      visitors: 2,
    });
    expect(
      projectCategory(
        "client.browser",
        "traffic.visitors",
        [
          row("chrome", undefined, "Chrome"),
          row(undefined, "ff", "Firefox"),
          row(undefined, undefined, "Safari"),
        ],
        true,
      ),
    ).toEqual({
      dimension: "client.browser",
      items: [
        { key: "chrome", label: "Chrome", value: 2 },
        { key: "ff", label: "Firefox", value: 2 },
        { key: "Safari", label: "Safari", value: 2 },
      ],
      truncated: true,
    });
    expect(
      projectCategory("client.browser", "traffic.bounce-rate", [], false),
    ).toBeNull();
  });
});

describe("traffic projection", () => {
  it("returns null without samples and for other definitions", () => {
    const empty = {
      views: 0,
      sessions: 0,
      visitors: 0,
      bounces: 0,
      totalDurationMs: 0,
      avgDurationMs: 0,
      bounceRate: 0,
    };
    const data = { ok: true, data: empty };
    expect(projectTraffic("traffic.avg-duration", data)).toEqual({
      value: null,
      reference: null,
      points: [],
    });
    expect(projectTraffic("traffic.views-per-session", data)?.value).toBeNull();
    expect(projectTraffic("traffic.bounces", data)?.value).toBe(0);
    expect(projectTraffic("traffic.sessions", data)?.value).toBe(0);
    expect(projectTraffic("event.count", data)).toBeNull();
    expect(isTrafficDefinition("traffic.views")).toBe(true);
    expect(isTrafficDefinition("hasOwnProperty")).toBe(false);
  });
});

import { describe, expect, it } from "vitest";

import {
  changeTone,
  relativeChange,
} from "@/lib/custom-dashboards/contract/definitions";
import { effectiveBindingFilters } from "@/lib/custom-dashboards/query/effective-filters";
import { projectTraffic } from "@/lib/custom-dashboards/query/traffic";
import type { OverviewData } from "@/lib/dashboard-api/contract/types";
import {
  analyticsFilterRegistry,
  FILTER_DOCUMENT_VERSION,
  filterScopePreferenceFromDocument,
  parseFilterDsl,
} from "@/lib/filter-contract";

const global = parseFilterDsl('geo.country eq "cn"', analyticsFilterRegistry);
const empty = { version: FILTER_DOCUMENT_VERSION, root: null } as const;

describe("effectiveBindingFilters", () => {
  it("intersects inherited filters and keeps either side alone when empty", () => {
    const both = effectiveBindingFilters(global, "auto", {
      filterMode: "inherit",
      filterDsl: 'page.path eq "/docs"',
      scopePreference: "auto",
    });
    expect(both.ok && both.filters.root?.kind).toBe("and");
    const onlyGlobal = effectiveBindingFilters(global, "auto", {
      filterMode: "inherit",
      filterDsl: "",
      scopePreference: "auto",
    });
    expect(onlyGlobal.ok && onlyGlobal.filters.root).toEqual(global.root);
    const none = effectiveBindingFilters(empty, "auto", {
      filterMode: "inherit",
      filterDsl: "",
      scopePreference: "auto",
    });
    expect(none.ok && none.filters.root).toBeNull();
  });

  it("ignores the global filter for independent bindings", () => {
    const result = effectiveBindingFilters(global, "visitor", {
      filterMode: "independent",
      filterDsl: 'page.path eq "/docs"',
      scopePreference: "session",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.filters.root?.kind).toBe("condition");
    expect(filterScopePreferenceFromDocument(result.filters)).toBe("session");
  });

  it("reports scope conflicts and invalid DSL instead of dropping conditions", () => {
    expect(
      effectiveBindingFilters(global, "visitor", {
        filterMode: "inherit",
        filterDsl: "",
        scopePreference: "session",
      }),
    ).toEqual({ ok: false, reason: "scope-conflict" });
    expect(
      effectiveBindingFilters(global, "auto", {
        filterMode: "inherit",
        filterDsl: "not a filter (",
        scopePreference: "auto",
      }),
    ).toEqual({ ok: false, reason: "invalid-filter" });
    const agreed = effectiveBindingFilters(global, "visitor", {
      filterMode: "inherit",
      filterDsl: "",
      scopePreference: "auto",
    });
    expect(agreed.ok && filterScopePreferenceFromDocument(agreed.filters)).toBe(
      "visitor",
    );
  });
});

describe("projectTraffic", () => {
  const metrics = (views: number, sessions: number, bounces: number) => ({
    views,
    sessions,
    visitors: 7,
    bounces,
    totalDurationMs: 0,
    avgDurationMs: views > 0 ? 1_000 : 0,
    bounceRate: 0,
  });
  const overview: OverviewData = {
    ok: true,
    data: metrics(30, 10, 4),
    previousData: metrics(0, 0, 0),
    detail: {
      interval: "day",
      data: [
        {
          bucket: 0,
          timestampMs: 1,
          views: 10,
          visitors: 3,
          sessions: 5,
          bounces: 1,
          totalDurationMs: 0,
          avgDurationMs: 0,
          source: "detail",
        },
        {
          bucket: 1,
          timestampMs: 2,
          views: 0,
          visitors: 0,
          sessions: 0,
          bounces: 0,
          totalDurationMs: 0,
          avgDurationMs: 0,
          source: "detail",
        },
      ],
    },
  };

  it("recomputes ratios and treats empty denominators as no sample", () => {
    expect(projectTraffic("traffic.bounce-rate", overview)).toEqual({
      value: 0.4,
      reference: null,
      points: [{ timestampMs: 1, value: 0.2 }],
    });
    expect(projectTraffic("traffic.views-per-session", overview)?.value).toBe(
      3,
    );
    expect(projectTraffic("traffic.visitors", overview)).toMatchObject({
      value: 7,
      reference: 7,
    });
    expect(projectTraffic("event.count", overview)).toBeNull();
  });
});

describe("change colouring", () => {
  it("follows the definition polarity", () => {
    expect(relativeChange(110, 100)).toBeCloseTo(0.1);
    expect(relativeChange(5, 0)).toBeNull();
    expect(relativeChange(null, 3)).toBeNull();
    expect(changeTone(0.1, "higher-better")).toBe("positive");
    expect(changeTone(0.1, "lower-better")).toBe("negative");
    expect(changeTone(-0.1, "lower-better")).toBe("positive");
    expect(changeTone(0.1, "neutral")).toBe("neutral");
    expect(changeTone(null, "higher-better")).toBe("neutral");
  });
});

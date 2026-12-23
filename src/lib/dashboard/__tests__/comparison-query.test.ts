import { describe, expect, it } from "vitest";

import { dashboardComparisonLabel } from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import {
  type DashboardComparisonQuery,
  resolveDashboardComparisonQuery,
} from "@/lib/dashboard/comparison-query";
import { parseFilterDocumentFromSearchParams } from "@/lib/dashboard/query-state";
import type { FilterFieldId } from "@/lib/filter-contract";
import { attachFilterScopePreference } from "@/lib/filter-contract";
import type { AppMessages } from "@/lib/i18n/messages";
const currentWindow = {
  preset: "7d" as const,
  from: 1_000_000,
  to: 1_604_800,
  interval: "day" as const,
  timeZone: "UTC",
};
const currentFilters = parseFilterDocumentFromSearchParams(
  new URLSearchParams({ "filter[page.path]": "/docs" }),
);
const messages = {
  dashboardHeader: {
    compareButton: "对比",
    previousPeriod: "上个周期",
  },
} as AppMessages;
describe("resolveDashboardComparisonQuery", () => {
  it("returns null when comparison is not active", () => {
    expect(
      resolveDashboardComparisonQuery(
        new URLSearchParams(),
        currentWindow,
        currentFilters,
      ),
    ).toBeNull();
  });

  it("returns null for same-period comparison without a comparison filter", () => {
    expect(
      resolveDashboardComparisonQuery(
        new URLSearchParams("compare=same"),
        currentWindow,
        currentFilters,
      ),
    ).toBeNull();
  });

  it("uses the current window and comparison filter for same-period comparison", () => {
    const result = resolveDashboardComparisonQuery(
      new URLSearchParams(
        "compare=same&compareFilter%5Bpage.path%5D=%2Fpricing",
      ),
      currentWindow,
      attachFilterScopePreference(currentFilters, "session"),
    );

    expect(result).toMatchObject({
      mode: "same",
      window: currentWindow,
      filters: {
        root: {
          kind: "condition",
          value: "/pricing",
        },
      },
    });
  });

  it("preserves explicit reference provenance even when the active filter is identical", () => {
    const samePredicate = resolveDashboardComparisonQuery(
      new URLSearchParams(
        "compare=previous&compareFilter%5Bpage.path%5D=%2Fdocs",
      ),
      currentWindow,
      currentFilters,
    );
    expect(samePredicate?.explicitFilter?.root).toEqual(currentFilters.root);
    const inherited = resolveDashboardComparisonQuery(
      new URLSearchParams("compare=previous"),
      currentWindow,
      currentFilters,
    );
    expect(inherited?.explicitFilter).toBeUndefined();
    expect(inherited?.filters).toEqual(currentFilters);
  });

  it("defaults a custom comparison filter to auto scope", () => {
    const result = resolveDashboardComparisonQuery(
      new URLSearchParams(
        "compare=previous&compareFilter%5Bpage.path%5D=%2Fpricing",
      ),
      currentWindow,
      parseFilterDocumentFromSearchParams(new URLSearchParams()),
    );

    expect(result?.filters.root).toMatchObject({
      kind: "condition",
      value: "/pricing",
    });
  });

  it("falls back to auto scope when the current filter has no scope metadata", () => {
    const result = resolveDashboardComparisonQuery(
      new URLSearchParams(
        "compare=previous&compareFilter%5Bpage.path%5D=%2Fpricing",
      ),
      currentWindow,
      {
        version: 1,
        root: {
          kind: "condition",
          target: {
            kind: "field",
            field: "page.path" as FilterFieldId,
          },
          operator: "eq",
          value: "/docs",
        },
      },
    );

    expect(result?.filters.root).toMatchObject({
      kind: "condition",
      value: "/pricing",
    });
  });

  it("shifts previous-period comparison and follows current filters by default", () => {
    const result = resolveDashboardComparisonQuery(
      new URLSearchParams("compare=previous"),
      currentWindow,
      attachFilterScopePreference(currentFilters, "visitor"),
    );

    expect(result).toMatchObject({
      mode: "previous",
      window: {
        from: 395_199,
        to: 1_000_000 - 1,
      },
      filters: currentFilters,
    });
  });

  it("ignores legacy comparison evaluation parameters", () => {
    const result = resolveDashboardComparisonQuery(
      new URLSearchParams(
        "compare=previous&compareEvalFrom=2026-01-01T00%3A00%3A00Z&compareEvalTo=2026-02-01T00%3A00%3A00Z",
      ),
      currentWindow,
      currentFilters,
    );

    expect(result?.window).toEqual({
      ...currentWindow,
      from: 395_199,
      to: 999_999,
    });
  });

  it("returns null when no previous window is available", () => {
    expect(
      resolveDashboardComparisonQuery(
        new URLSearchParams("compare=previous"),
        { ...currentWindow, from: 0, to: 100 },
        currentFilters,
      ),
    ).toBeNull();
  });

  it("labels an unfiltered previous comparison as the previous period", () => {
    const comparisonQuery: DashboardComparisonQuery = {
      mode: "previous",
      window: currentWindow,
      filters: { version: 1, root: null },
    };

    expect(dashboardComparisonLabel(messages, comparisonQuery)).toBe(
      "上个周期",
    );
  });

  it("labels filtered comparisons consistently as comparisons", () => {
    const comparisonQuery: DashboardComparisonQuery = {
      mode: "previous",
      window: currentWindow,
      filters: currentFilters,
    };

    expect(dashboardComparisonLabel(messages, comparisonQuery)).toBe("对比");
  });
});

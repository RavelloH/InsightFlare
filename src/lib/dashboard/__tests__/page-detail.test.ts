import { describe, expect, it } from "vitest";

import {
  dashboardFilterValue,
  EMPTY_DASHBOARD_FILTER_DOCUMENT,
  serializeDashboardSearchParams,
  setDashboardFilterValue,
  withDashboardFilterSearchParams,
} from "@/lib/dashboard/filter-state";
import {
  normalizePagePath,
  PAGE_DETAIL_QUERY_PARAM,
  slugifyPagePath,
} from "@/lib/dashboard/page-detail";
import {
  analyticsFilterRegistry,
  parseFilterParams,
} from "@/lib/filter-contract";

describe("dashboard page detail helpers", () => {
  describe("normalizePagePath", () => {
    it("keeps rooted paths as they are stored", () => {
      expect(normalizePagePath("/docs/")).toBe("/docs/");
      expect(normalizePagePath("/docs")).toBe("/docs");
      expect(normalizePagePath("/docs//guide/")).toBe("/docs//guide/");
      expect(normalizePagePath(" /pricing/ ")).toBe("/pricing/");
      expect(normalizePagePath("/")).toBe("/");
    });

    it.each([
      ["with a trailing slash", "/docs/"],
      ["without a trailing slash", "/docs"],
      ["for the home page", "/"],
      ["with a repeated slash", "/docs//guide"],
      ["longer than 240 characters", `/${"%E5%86%85".repeat(60)}/`],
      ["as long as the tracker stores", `/${"a".repeat(2047)}`],
    ])("filters details by the stored path %s", (_, stored) => {
      const opened = normalizePagePath(
        new URLSearchParams(
          serializeDashboardSearchParams(
            new URLSearchParams({ [PAGE_DETAIL_QUERY_PARAM]: stored }),
          ),
        ).get(PAGE_DETAIL_QUERY_PARAM),
      );
      const filters = setDashboardFilterValue(
        EMPTY_DASHBOARD_FILTER_DOCUMENT,
        "path",
        opened,
      );
      const received = parseFilterParams(
        withDashboardFilterSearchParams(new URLSearchParams(), filters),
        analyticsFilterRegistry,
      );

      expect(dashboardFilterValue(received, "path")).toBe(stored);
    });

    it("rejects missing and non-rooted values", () => {
      expect(normalizePagePath(null)).toBeNull();
      expect(normalizePagePath("")).toBeNull();
      expect(normalizePagePath("docs")).toBeNull();
    });
  });

  describe("slugifyPagePath", () => {
    it("creates stable slugs for root, normal, and symbolic paths", () => {
      expect(slugifyPagePath("/")).toBe("home");
      expect(slugifyPagePath("/Docs/Getting Started")).toBe(
        "docs-getting-started",
      );
      expect(slugifyPagePath("/---")).toBe("page");
      expect(slugifyPagePath("not-rooted")).toBe("page");
    });
  });
});

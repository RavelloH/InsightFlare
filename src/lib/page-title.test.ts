import { describe, expect, it } from "vitest";

import { dashboardPageTitle, sharePageTitle } from "@/lib/page-title";

describe("dashboardPageTitle", () => {
  it("matches the former root metadata template", () => {
    expect(dashboardPageTitle("Sign in", {})).toBe("Sign in - InsightFlare");
  });

  it("matches the former team metadata template", () => {
    expect(
      dashboardPageTitle("Sites", {
        teamContext: { activeTeam: { name: "Product" } },
      }),
    ).toBe("Sites · Product - InsightFlare");
  });

  it("matches the former site metadata template", () => {
    expect(
      dashboardPageTitle("Overview", {
        siteContext: {
          activeSite: { name: "Docs" },
          activeTeam: { name: "Product" },
        },
      }),
    ).toBe("Overview · Docs · Product - InsightFlare");
  });
});

describe("sharePageTitle", () => {
  it("formats the shared index route title without a subpage title", () => {
    expect(sharePageTitle("Docs")).toBe("Docs - InsightFlare");
    expect(sharePageTitle("Docs", "   ")).toBe("Docs - InsightFlare");
  });

  it("formats shared subpage titles with section, site name, and brand", () => {
    expect(sharePageTitle("Docs", "Browsers")).toBe(
      "Browsers · Docs - InsightFlare",
    );
    expect(sharePageTitle("Docs", "ブラウザー")).toBe(
      "ブラウザー · Docs - InsightFlare",
    );
  });
});

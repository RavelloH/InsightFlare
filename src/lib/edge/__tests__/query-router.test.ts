import { describe, expect, it } from "vitest";

import {
  assertOperationAllowed,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  applyPublicQueryPolicy,
  DASHBOARD_QUERY_PATHS,
  operationForQueryRoute,
  PUBLIC_QUERY_PATHS,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";
describe("query route policy", () => {
  it("exposes only the intended public paths", () => {
    expect(PUBLIC_QUERY_PATHS).toContain("overview");
    expect(PUBLIC_QUERY_PATHS).toContain("filter-values");
    expect(PUBLIC_QUERY_PATHS).not.toContain("page-query");
    expect(PUBLIC_QUERY_PATHS).not.toContain("page-hash");
    expect(PUBLIC_QUERY_PATHS).not.toContain("overview-source-link");
    expect(PUBLIC_QUERY_PATHS).toContain("overview-geo-country");
    expect(PUBLIC_QUERY_PATHS).toContain("overview-geo-continent");
    expect(PUBLIC_QUERY_PATHS).toContain("overview-geo-timezone");
    expect(PUBLIC_QUERY_PATHS).not.toContain("overview-geo-region");
    expect(PUBLIC_QUERY_PATHS).not.toContain("overview-geo-city");
    expect(PUBLIC_QUERY_PATHS).not.toContain("overview-geo-organization");
    expect(PUBLIC_QUERY_PATHS).toContain("overview-source-channel");
    expect(PUBLIC_QUERY_PATHS).toContain("referrer-channel-dimension-trend");
    expect(PUBLIC_QUERY_PATHS).not.toContain("visitors");
    expect(PUBLIC_QUERY_PATHS).not.toContain("sessions");
    expect(PUBLIC_QUERY_PATHS).not.toContain("visitor-detail");
    expect(PUBLIC_QUERY_PATHS).not.toContain("session-detail");
    expect(PUBLIC_QUERY_PATHS).not.toContain("event-record-detail");
    expect(DASHBOARD_QUERY_PATHS).toContain("overview-geo-region");
    expect(DASHBOARD_QUERY_PATHS).toContain("overview-geo-city");
    expect(DASHBOARD_QUERY_PATHS).toContain("overview-geo-organization");
    expect(DASHBOARD_QUERY_PATHS).toContain("event-record-detail");
    expect(DASHBOARD_QUERY_PATHS).toContain("funnels");
    expect(DASHBOARD_QUERY_PATHS).toContain("overview-source-channel");
  });

  it("maps protocol paths to typed operation capabilities", () => {
    expect(operationForQueryRoute("overview")).toBe("overview");
    expect(operationForQueryRoute("event-type-fields")).toBe("event-fields");
    expect(operationForQueryRoute("event-type-field-values")).toBe(
      "event-field-values",
    );
    expect(operationForQueryRoute("session-detail")).toBe("session-detail");
    expect(operationForQueryRoute("funnels")).toBe("funnel-analysis");
    expect(operationForQueryRoute("browser-radar")).toBe("radar");
    expect(operationForQueryRoute("client-cross-breakdown")).toBe(
      "cross-dimension",
    );
  });

  it("denies public sensitive filters and dimensions before source selection", () => {
    for (const query of [
      "?query=secret",
      "?sourceLink=https%3A%2F%2Fexample.com%2Fsecret",
      "?filterKey=sourceLink",
      "?primaryDimension=page.query",
      "?primaryDimension=page.hash",
      "?secondaryDimension=referrer.url",
      "?primaryDimension=user.id",
      "?secondaryDimension=user.name",
      "?primaryDimension=geo.region",
      "?primaryDimension=geo.city",
      "?secondaryDimension=geo.organization",
      "?primaryDimension=USER.ID",
      "?secondaryDimension=Geo.City",
    ]) {
      expect(
        applyPublicQueryPolicy(new URL(`https://edge.test/share${query}`))
          .allowed,
        query,
      ).toBe(false);
    }

    for (const query of [
      "?primaryDimension=browser&secondaryDimension=operatingSystem",
      "?primaryDimension=osVersion&secondaryDimension=deviceType",
      "?primaryDimension=language&secondaryDimension=screenSize",
      "?primaryDimension=geo.country&secondaryDimension=geo.continent",
      "?primaryDimension=geo.timeZone&secondaryDimension=page.path",
    ]) {
      expect(
        applyPublicQueryPolicy(new URL(`https://edge.test/share${query}`))
          .allowed,
        query,
      ).toBe(true);
    }
  });

  it("removes public detail switches without changing permitted inputs", () => {
    const source = new URL(
      "https://edge.test/share/pages?details=true&fullUrl=true&preset=today",
    );
    const decision = applyPublicQueryPolicy(source);
    expect(decision.allowed).toBe(true);
    expect(decision.url.searchParams.has("details")).toBe(false);
    expect(decision.url.searchParams.has("fullUrl")).toBe(false);
    expect(decision.url.searchParams.get("preset")).toBe("today");
  });

  it("does not grant private-only operations to public contexts", () => {
    const publicContext = siteQueryContext("site-1", "public-share");
    expect(
      assertOperationAllowed(publicContext, "event-record-detail"),
    ).toMatchObject({
      kind: "capability-denied",
    });
    expect(assertOperationAllowed(publicContext, "event-fields")).toMatchObject(
      { kind: "capability-denied" },
    );
    expect(
      assertOperationAllowed(publicContext, "event-field-values"),
    ).toMatchObject({ kind: "capability-denied" });
    expect(assertOperationAllowed(publicContext, "filter-values")).toBeNull();
    expect(assertOperationAllowed(publicContext, "overview")).toBeNull();
  });
});

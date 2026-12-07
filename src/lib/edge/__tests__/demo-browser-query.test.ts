import { afterEach, describe, expect, it, vi } from "vitest";

import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";
import { executeDemoBrowserQuery } from "@/lib/demo/runtime/browser-query";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import { operationForQueryRoute } from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";
import { executeMockQuery } from "@/lib/edge/analytics/interfaces/mock";
import type { Env } from "@/lib/edge/types";
import {
  analyticsFilterRegistry,
  parseFilterDsl,
  serializeFilterParams,
} from "@/lib/filter-contract";

const siteId = "demo-site-001";
const now = Date.parse("2026-12-05T12:00:00Z");
const from = now - 7 * 86_400_000;

function comparable(payload: unknown) {
  const {
    requestId: _requestId,
    timestamp: _timestamp,
    ...rest
  } = payload as Record<string, unknown>;
  return rest;
}

describe("browser Demo query parity", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    ["overview", {}],
    ["trend", { interval: "day" }],
    ["overview-page-path", { limit: "10" }],
    ["overview-geo-points", {}],
    ["overview-source-channel", { compare: "previous" }],
    ["visitors", { limit: "10" }],
    ["sessions", { limit: "10" }],
    ["events-summary", {}],
    ["events-records", { limit: "10" }],
    ["overview", { "filter[geo.country]": "US" }],
    ["overview", { timeZone: "Asia/Tokyo", "filter[page.path]": "/docs" }],
    ["overview", { from: "invalid" }],
    ["event-type-detail", {}],
  ] as const)("matches HTTP fixture %s (%j)", async (endpoint, extra) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const url = new URL("https://demo.invalid/api/private/" + endpoint);
    url.search = new URLSearchParams({
      siteId,
      from: String(from),
      to: String(now),
      ...extra,
    }).toString();
    const server = await executeMockQuery({
      request: new Request(url),
      url,
      siteId,
      operation: operationForQueryRoute(endpoint),
      queryContext: siteQueryContext(siteId, "private-dashboard"),
    });
    const browser = await executeDemoBrowserQuery(url.pathname + url.search);
    expect(browser.status).toBe(server.status);
    expect(comparable(browser.payload)).toEqual(
      comparable(await server.json()),
    );
  });

  it.each([
    ["overview", {}],
    ["pages", { details: "1" }],
    ["referrers", { fullUrl: "1" }],
    ["referrer-summary", {}],
    ["overview", { "filter[geo.country]": "US" }],
    ["overview", { query: "secret" }],
    ["filter-values", { filterKey: "sourceLink" }],
    ["visitors", {}],
  ] as const)(
    "matches public HTTP fixture %s (%j)",
    async (endpoint, extra) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      vi.stubEnv("VITE_DEMO_MODE", "1");
      const { executePublicQuery } =
        await import("@/lib/edge/analytics/interfaces/dashboard/public");
      const url = new URL(
        "https://demo.invalid/api/public/share/acme-corp-com/" + endpoint,
      );
      url.search = new URLSearchParams({
        from: String(from),
        to: String(now),
        ...extra,
      }).toString();
      const server = await executePublicQuery({
        env: {} as Env,
        siteId,
        pathname: endpoint,
        url,
        request: new Request(url),
      });
      const browser = await executeDemoBrowserQuery(url.pathname + url.search);
      expect(browser.status).toBe(server.status);
      expect(comparable(browser.payload)).toEqual(
        comparable(await server.json()),
      );
    },
  );

  it.each([
    'count(EVENT { $.name eq "purchase" }) gte 1',
    'sequence([EVENT { $.name eq "signup" }, EVENT { $.name eq "purchase" }]) { $span lte 7d } exists',
    'SESSION { sequence([PAGE { $.path eq "/pricing" }, EVENT { $.name eq "purchase" }]) { $span lte 7d } exists } exists',
  ])(
    "matches HTTP complex filter %s",
    async (dsl) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      const url = new URL("https://demo.invalid/api/private/overview");
      url.search = new URLSearchParams({
        siteId,
        from: String(from),
        to: String(now),
        interval: "day",
      }).toString();
      for (const [key, value] of serializeFilterParams(
        parseFilterDsl(dsl, analyticsFilterRegistry),
        analyticsFilterRegistry,
      ))
        url.searchParams.append(key, value);
      const server = await executeMockQuery({
        request: new Request(url),
        url,
        siteId,
        operation: "overview",
        queryContext: siteQueryContext(siteId, "private-dashboard"),
      });
      const browser = await executeDemoBrowserQuery(url.pathname + url.search);
      expect(browser.status).toBe(server.status);
      expect(comparable(browser.payload)).toEqual(
        comparable(await server.json()),
      );
    },
    15_000,
  );

  it.each<Record<string, string>>([
    { interval: "day" },
    { interval: "hour", timeZone: "Asia/Tokyo" },
    { from: "invalid" },
    { interval: "hour", from: "0" },
  ])(
    "matches HTTP team dashboard (%j)",
    async (extra) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      vi.stubEnv("VITE_DEMO_MODE", "1");
      const { executePrivateTeamDashboard } =
        await import("@/lib/edge/analytics/interfaces/dashboard/private");
      const teamId = "demo-team-001";
      const url = new URL("https://demo.invalid/api/private/team-dashboard");
      url.search = new URLSearchParams({
        teamId,
        from: String(from),
        to: String(now),
        ...extra,
      }).toString();
      const server = await executePrivateTeamDashboard({
        env: {} as Env,
        teamId,
        allowedSiteIds: DEMO_SITE_PROFILES.filter(
          (s) => s.teamId === teamId,
        ).map((s) => s.id),
        url,
        request: new Request(url),
      });
      const browser = await executeDemoBrowserQuery(url.pathname + url.search);
      expect(browser.status).toBe(server.status);
      expect(comparable(browser.payload)).toEqual(
        comparable(await server.json()),
      );
    },
    15_000,
  );

  it("rejects unknown sites, external origins and stateful management routes", async () => {
    for (const url of [
      "/api/private/overview?siteId=not-a-demo-site",
      "https://example.com/api/private/overview?siteId=demo-site-001",
      "/api/private/admin/sites?siteId=demo-site-001",
      "/api/private/admin/users?siteId=demo-site-001",
      "/api/public/share/unknown-site/overview",
      "/api/private/team-dashboard?teamId=unknown-team",
    ]) {
      expect((await executeDemoBrowserQuery(url)).status).toBe(404);
    }
  });
});

import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DashboardCacheModule from "@/lib/edge/analytics/composition/dashboard-cache";
import {
  PUBLIC_QUERY_CACHE_OPTIONS,
  withDashboardCache,
} from "@/lib/edge/analytics/composition/dashboard-cache";
import { handleOverviewContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/overview";
import type * as SiteAccessModule from "@/lib/edge/auth/site-access";
import { fetchPublicSite } from "@/lib/edge/auth/site-access";
import { publicQueryRoutes } from "@/lib/hono/routes/public/query";
import type { AppEnv } from "@/lib/hono/types";
vi.mock(
  "@/lib/edge/analytics/composition/dashboard-cache",
  async (importOriginal) => {
    const actual = await importOriginal<typeof DashboardCacheModule>();
    return {
      ...actual,
      withDashboardCache: vi.fn(
        async (
          _ctx: ExecutionContext,
          _url: URL,
          loader: () => Promise<Response>,
        ) => loader(),
      ),
    };
  },
);
vi.mock("@/lib/edge/auth/site-access", async (importOriginal) => {
  const actual = await importOriginal<typeof SiteAccessModule>();
  return {
    ...actual,
    fetchPublicSite: vi.fn(),
  };
});
vi.mock("@/lib/edge/analytics/interfaces/dashboard/protocol/overview", () => ({
  handleOverviewContract: vi.fn(),
  handleTrendContract: vi.fn(),
}));
vi.mock("@/lib/edge/analytics/interfaces/dashboard/protocol/pages", () => ({
  handlePagesContract: vi.fn(),
  handleReferrersContract: vi.fn(),
}));
const env = { DB: {} };
const dispatchQueryRoute = vi.fn();
const ctx = {
  passThroughOnException: vi.fn(),
  waitUntil: vi.fn(),
} as unknown as ExecutionContext;
function request(path: string, init?: RequestInit): Request {
  return new Request(`https://app.test${path}`, init);
}
function createApp() {
  const app = new Hono<AppEnv>();
  app.route("/api/public/share", publicQueryRoutes);
  return app;
}
describe("Hono public query routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchPublicSite).mockResolvedValue({
      id: "site-1",
      name: "Public Site",
      domain: "public.test",
    });
    vi.mocked(dispatchQueryRoute).mockResolvedValue(new Response("query"));
    vi.mocked(handleOverviewContract).mockResolvedValue(new Response("query"));
  });

  it("returns public site metadata through the public cache wrapper", async () => {
    const app = createApp();

    const response = await app.fetch(
      request("/api/public/share/demo/site"),
      env as never,
      ctx,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data: { slug: string; id: string };
    };

    expect(body).toMatchObject({
      ok: true,
      data: { slug: "demo", id: "site-1" },
    });
    expect(fetchPublicSite).toHaveBeenCalledWith(
      env,
      new URL("https://app.test/api/public/share/demo/site"),
    );
    expect(withDashboardCache).toHaveBeenCalledWith(
      ctx,
      new URL("https://app.test/api/public/share/demo/site"),
      expect.any(Function),
      expect.objectContaining({
        ...PUBLIC_QUERY_CACHE_OPTIONS,
        identity: {
          scope: "public",
          tenantId: "site-1",
          route: "site",
        },
        request: expect.any(Request),
      }),
    );
    expect(dispatchQueryRoute).not.toHaveBeenCalled();
  });

  it("uses an empty slug fallback for malformed mounted site metadata paths", async () => {
    const app = new Hono<AppEnv>();
    app.route("/", publicQueryRoutes);

    const response = await app.fetch(request("/demo/site"), env as never, ctx);
    const body = (await response.json()) as {
      ok: boolean;
      data: { slug: string; id: string };
    };

    expect(body).toMatchObject({
      ok: true,
      data: { slug: "demo", id: "site-1" },
    });
  });

  it("routes public allowlist queries with publicMode and public cache options", async () => {
    const app = createApp();

    const response = await app.fetch(
      request("/api/public/share/demo/overview?preset=today"),
      env as never,
      ctx,
    );

    await expect(response.text()).resolves.toBe("query");
    expect(withDashboardCache).toHaveBeenCalledWith(
      ctx,
      new URL("https://app.test/api/public/share/demo/overview?preset=today"),
      expect.any(Function),
      expect.objectContaining({
        ...PUBLIC_QUERY_CACHE_OPTIONS,
        identity: {
          scope: "public",
          tenantId: "site-1",
          route: "overview",
        },
        request: expect.any(Request),
      }),
    );
    expect(handleOverviewContract).toHaveBeenCalledWith(
      env,
      "site-1",
      new URL("https://app.test/api/public/share/demo/overview?preset=today"),
      expect.objectContaining({ requestId: expect.any(String) }),
      expect.objectContaining({ subject: { kind: "site", siteId: "site-1" } }),
    );
    expect(dispatchQueryRoute).not.toHaveBeenCalled();
  });

  it("rejects public mutations before site lookup and cache", async () => {
    const app = createApp();

    const response = await app.fetch(
      request("/api/public/share/demo/overview", { method: "POST" }),
      env as never,
      ctx,
    );

    expect(response.status).toBe(405);
    expect(fetchPublicSite).not.toHaveBeenCalled();
    expect(withDashboardCache).not.toHaveBeenCalled();
    expect(dispatchQueryRoute).not.toHaveBeenCalled();
  });

  it("does not enter cache when public site resolution fails", async () => {
    vi.mocked(fetchPublicSite).mockResolvedValueOnce(
      new Response("missing", { status: 404 }),
    );
    const app = createApp();

    const response = await app.fetch(
      request("/api/public/share/missing/overview"),
      env as never,
      ctx,
    );

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("missing");
    expect(withDashboardCache).not.toHaveBeenCalled();
    expect(dispatchQueryRoute).not.toHaveBeenCalled();
  });

  it("keeps private-only endpoints behind the public query allowlist", async () => {
    vi.mocked(dispatchQueryRoute).mockResolvedValueOnce(
      new Response("not found", { status: 404 }),
    );
    const app = createApp();

    for (const path of [
      "/api/public/share/demo/events-records",
      "/api/public/share/demo/overview-geo-region",
      "/api/public/share/demo/overview-geo-city",
      "/api/public/share/demo/overview-geo-organization",
      "/api/public/share/demo/client-cross-breakdown?primaryDimension=user.id&secondaryDimension=browser",
      "/api/public/share/demo/client-cross-breakdown?primaryDimension=browser&secondaryDimension=user.name",
      "/api/public/share/demo/client-cross-breakdown?primaryDimension=geo.region&secondaryDimension=browser",
      "/api/public/share/demo/client-cross-breakdown?primaryDimension=geo.city&secondaryDimension=browser",
      "/api/public/share/demo/client-cross-breakdown?primaryDimension=geo.organization&secondaryDimension=browser",
      "/api/public/share/demo/client-cross-breakdown?primaryDimension=page.query&secondaryDimension=browser",
      "/api/public/share/demo/client-cross-breakdown?primaryDimension=page.hash&secondaryDimension=browser",
      "/api/public/share/demo/client-cross-breakdown?primaryDimension=referrer.url&secondaryDimension=browser",
      "/api/public/share/demo/client-cross-breakdown?primaryDimension=USER.ID&secondaryDimension=Geo.City",
    ]) {
      const response = await app.fetch(request(path), env as never, ctx);
      expect(response.status, path).toBe(404);
    }
    expect(withDashboardCache).not.toHaveBeenCalled();
    expect(dispatchQueryRoute).not.toHaveBeenCalled();
  });

  it("derives the query path without the share segment for catch-all routes", async () => {
    const app = new Hono<AppEnv>();
    app.route("/", publicQueryRoutes);

    const response = await app.fetch(
      request("/demo/some-catch-all-path"),
      env as never,
      ctx,
    );

    expect(response.status).toBe(404);
    expect(fetchPublicSite).toHaveBeenCalled();
  });
});

import { type Handler, Hono, type MiddlewareHandler } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type * as ApiKeyAuthModule from "@/lib/edge/auth/api-key-auth";
import type { Env } from "@/lib/edge/types";
import { apiNoCacheMiddleware } from "@/lib/hono/middleware/api-cache";
import {
  authenticateApiKeyMiddleware,
  requireApiScopeMiddleware,
} from "@/lib/hono/middleware/api-key";
import { dashboardCacheMiddleware } from "@/lib/hono/middleware/dashboard-cache";
import {
  errorBoundaryMiddleware,
  handleHonoError,
} from "@/lib/hono/middleware/error-boundary";
import {
  requireMethodMiddleware,
  requireMethodsMiddleware,
} from "@/lib/hono/middleware/method";
import { requestIdMiddleware } from "@/lib/hono/middleware/request-id";
import { requireSessionMiddleware } from "@/lib/hono/middleware/session";
import {
  resolveApiAnalyticsSiteMiddleware,
  resolveApiSiteMiddleware,
  resolvePrivateSiteMiddleware,
  resolvePublicSiteMiddleware,
} from "@/lib/hono/middleware/site";
import type { AppEnv } from "@/lib/hono/types";
import { responseContext } from "@/lib/hono/utils/context";
import { internalServerError } from "@/lib/hono/utils/response";
vi.mock("@/lib/edge/auth/api-key-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiKeyAuthModule>();
  return {
    ...actual,
    authenticateApiKey: vi.fn(),
  };
});
vi.mock("@/lib/edge/analytics/composition/dashboard-cache", () => ({
  withDashboardCache: vi.fn(
    async (
      _ctx: ExecutionContext,
      _url: URL,
      loader: () => Promise<Response>,
    ) => loader(),
  ),
}));
vi.mock("@/lib/edge/auth/site-access", () => ({
  fetchPublicSite: vi.fn(),
  resolvePrivateSiteForSession: vi.fn(),
}));
vi.mock("@/lib/edge/auth/session-auth", () => ({
  requireSession: vi.fn(),
}));
const { authenticateApiKey } = await import("@/lib/edge/auth/api-key-auth");
const { withDashboardCache } =
  await import("@/lib/edge/analytics/composition/dashboard-cache");
const { fetchPublicSite, resolvePrivateSiteForSession } =
  await import("@/lib/edge/auth/site-access");
const { requireSession } = await import("@/lib/edge/auth/session-auth");
const ctx = {
  passThroughOnException: vi.fn(),
  waitUntil: vi.fn(),
} as unknown as ExecutionContext;
const principal: ApiKeyPrincipal = {
  keyId: "key-1",
  teamId: "team-1",
  prefix: "if_123",
  scopes: ["analytics:read"],
  siteIds: ["site-1"],
};
const session = {
  userId: "user-1",
  username: "user",
  displayName: "User",
  systemRole: "user" as const,
  exp: 9999999999,
};
function request(path: string, init?: RequestInit): Request {
  return new Request(`https://app.test${path}`, init);
}
function createApp(
  middleware: MiddlewareHandler<AppEnv>,
  handler: Handler<AppEnv>,
) {
  const app = new Hono<AppEnv>();
  app.use("*", middleware);
  app.all("*", handler);
  return app;
}
function createPrivateSiteApp(handler: Handler<AppEnv>) {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("session", session);
    await next();
  });
  app.use("*", resolvePrivateSiteMiddleware());
  app.all("*", handler);
  return app;
}
function createEnv(first: unknown = null): Env {
  return {
    DB: {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => first),
        })),
      })),
    },
  } as unknown as Env;
}
function responseWithThrowingHeaderSet(): Response {
  const response = new Response("upgraded");
  const headers = new Headers(response.headers);
  const set = vi.spyOn(headers, "set").mockImplementation(() => {
    throw new TypeError("Can't modify immutable headers.");
  });
  Object.defineProperty(response, "headers", { value: headers });
  set.mockClear();
  return response;
}
describe("Hono middleware foundation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stores the shared request id value", async () => {
    const app = createApp(requestIdMiddleware(), (c) =>
      c.json({ requestId: c.get("requestId") }),
    );

    const response = await app.fetch(
      request("/api/private/overview", {
        headers: { "x-request-id": "req-123" },
      }),
      createEnv(),
      ctx,
    );

    await expect(response.json()).resolves.toEqual({ requestId: "req-123" });
  });

  it("returns the shared response context from Hono variables", () => {
    expect(
      responseContext({
        get: (key: string) => (key === "requestId" ? "req-ctx" : undefined),
      } as never),
    ).toEqual({ requestId: "req-ctx" });
  });

  it("maps thrown errors through the shared error response", async () => {
    const app = new Hono<AppEnv>();
    app.onError(handleHonoError);
    app.get("*", () => {
      throw new Error("boom");
    });

    const response = await app.fetch(request("/api/private/overview"), {}, ctx);
    const body = (await response.json()) as { error: { code: string } };

    expect(response.status).toBe(500);
    expect(body.error.code).toBe("internal_server_error");
  });

  it("uses the default internal error message for empty non-Error values", async () => {
    const response = internalServerError(request("/api/private/overview"), "");
    const body = (await response.json()) as { error: { message: string } };

    expect(response.status).toBe(500);
    expect(body.error.message).toBe("Internal Server Error");
  });

  it("passes thrown Response values through the error boundary middleware", async () => {
    const app = createApp(errorBoundaryMiddleware(), () => {
      throw new Response("teapot", { status: 418 });
    });

    const response = await app.fetch(request("/api/private/overview"), {}, ctx);

    expect(response.status).toBe(418);
    await expect(response.text()).resolves.toBe("teapot");
  });

  it("maps non-Response errors through the error boundary middleware", async () => {
    const app = createApp(errorBoundaryMiddleware(), () => {
      throw "boom";
    });

    const response = await app.fetch(request("/api/private/overview"), {}, ctx);
    const body = (await response.json()) as { error: { code: string } };

    expect(response.status).toBe(500);
    expect(body.error.code).toBe("internal_server_error");
  });

  it("maps Error instances through the error boundary middleware", async () => {
    const middleware = errorBoundaryMiddleware();
    const logger = { error: vi.fn() };
    const c = {
      req: { raw: request("/api/private/overview") },
      get: vi.fn(() => logger),
    } as never;

    const response = (await middleware(c, async () => {
      throw new Error("middleware boom");
    })) as Response;

    const body = (await response.json()) as { error: { message: string } };

    expect(response.status).toBe(500);
    expect(body.error.message).toBe("middleware boom");
    expect(logger.error).toHaveBeenCalledWith(
      "request.unhandled_error",
      expect.objectContaining({
        errorName: "Error",
        errorMessage: "middleware boom",
      }),
    );
  });

  it("guards exact and grouped methods with the API v1 response shape", async () => {
    const exact = createApp(requireMethodMiddleware("POST"), () =>
      Response.json({ ok: true }),
    );
    const grouped = createApp(requireMethodsMiddleware(["GET", "HEAD"]), () =>
      Response.json({ ok: true }),
    );

    const exactResponse = await exact.fetch(
      request("/api/v1/sites", { method: "GET" }),
      createEnv(),
      ctx,
    );
    const groupedResponse = await grouped.fetch(
      request("/api/v1/sites", { method: "POST" }),
      createEnv(),
      ctx,
    );

    expect(exactResponse.status).toBe(405);
    expect(groupedResponse.status).toBe(405);
    await expect(exactResponse.json()).resolves.toMatchObject({
      error: { code: "method_not_allowed" },
    });
  });

  it("continues allowed method middleware branches", async () => {
    const exact = createApp(requireMethodMiddleware("POST"), () =>
      Response.json({ ok: true }),
    );
    const grouped = createApp(requireMethodsMiddleware(["GET", "HEAD"]), () =>
      Response.json({ ok: true }),
    );

    const exactResponse = await exact.fetch(
      request("/api/v1/sites", { method: "POST" }),
      createEnv(),
      ctx,
    );
    const groupedResponse = await grouped.fetch(
      request("/api/v1/sites", { method: "HEAD" }),
      createEnv(),
      ctx,
    );

    expect(exactResponse.status).toBe(200);
    expect(groupedResponse.status).toBe(200);
  });

  it("stores authenticated session claims", async () => {
    vi.mocked(requireSession).mockResolvedValue({
      userId: "user-1",
      username: "user",
      displayName: "User",
      systemRole: "user",
      exp: 1,
    });
    const app = createApp(requireSessionMiddleware(), (c) =>
      c.json({ userId: c.get("session")?.userId }),
    );

    const response = await app.fetch(
      request("/api/private/admin/users"),
      createEnv(),
      ctx,
    );

    await expect(response.json()).resolves.toEqual({ userId: "user-1" });
  });

  it("short-circuits missing sessions with the shared unauthorized response", async () => {
    vi.mocked(requireSession).mockResolvedValue(null);
    const app = createApp(requireSessionMiddleware(), () =>
      Response.json({ ok: true }),
    );

    const response = await app.fetch(
      request("/api/private/admin/users"),
      createEnv(),
      ctx,
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "unauthorized" },
    });
  });

  it("stores API key principals and reuses the shared scope checks", async () => {
    vi.mocked(authenticateApiKey).mockResolvedValue(principal);
    const app = createApp(authenticateApiKeyMiddleware(), (c) =>
      c.json({ teamId: c.get("apiPrincipal")?.teamId }),
    );

    const response = await app.fetch(
      request("/api/v1/sites"),
      createEnv(),
      ctx,
    );

    await expect(response.json()).resolves.toEqual({ teamId: "team-1" });
  });

  it("short-circuits invalid API keys and insufficient API scopes", async () => {
    vi.mocked(authenticateApiKey).mockResolvedValueOnce(
      new Response("invalid", { status: 401 }),
    );
    const authApp = createApp(authenticateApiKeyMiddleware(), () =>
      Response.json({ ok: true }),
    );
    const deniedApp = createApp(requireApiScopeMiddleware("site:write"), () =>
      Response.json({ ok: true }),
    );

    const authResponse = await authApp.fetch(
      request("/api/v1/sites"),
      createEnv(),
      ctx,
    );
    vi.mocked(authenticateApiKey).mockResolvedValueOnce(principal);
    const deniedResponse = await deniedApp.fetch(
      request("/api/v1/sites"),
      createEnv(),
      ctx,
    );

    expect(authResponse.status).toBe(401);
    await expect(authResponse.text()).resolves.toBe("invalid");
    expect(deniedResponse.status).toBe(403);
    await expect(deniedResponse.json()).resolves.toMatchObject({
      error: { code: "insufficient_scope" },
    });
  });

  it("short-circuits API scope checks when authentication fails", async () => {
    vi.mocked(authenticateApiKey).mockResolvedValueOnce(
      new Response("invalid", { status: 401 }),
    );
    const app = createApp(requireApiScopeMiddleware("analytics:read"), () =>
      Response.json({ ok: true }),
    );

    const response = await app.fetch(
      request("/api/v1/sites"),
      createEnv(),
      ctx,
    );

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe("invalid");
  });

  it("continues API scope middleware when a principal is already available", async () => {
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("apiPrincipal", principal);
      await next();
    });
    app.use("*", requireApiScopeMiddleware("analytics:read"));
    app.get("*", (c) => c.json({ teamId: c.get("apiPrincipal")?.teamId }));

    const response = await app.fetch(
      request("/api/v1/sites"),
      createEnv(),
      ctx,
    );

    await expect(response.json()).resolves.toEqual({ teamId: "team-1" });
  });

  it("resolves private, public, and API site context", async () => {
    vi.mocked(resolvePrivateSiteForSession).mockResolvedValue({
      id: "private-site",
      name: "Private Site",
      domain: "app.test",
    });
    vi.mocked(fetchPublicSite).mockResolvedValue({
      id: "public-site",
      name: "Public Site",
      domain: "app.test",
    });

    const privateApp = createPrivateSiteApp((c) =>
      c.json({ id: c.get("privateSite")?.id }),
    );
    const publicApp = new Hono<AppEnv>();
    publicApp.use("/:slug/*", resolvePublicSiteMiddleware());
    publicApp.get("/:slug/site", (c) =>
      c.json({ slug: c.get("publicSite")?.slug }),
    );
    const apiApp = new Hono<AppEnv>();
    apiApp.use("*", async (c, next) => {
      c.set("apiPrincipal", principal);
      await next();
    });
    apiApp.use("/sites/:siteId/*", resolveApiSiteMiddleware());
    apiApp.get("/sites/:siteId/overview", (c) => c.json(c.get("apiSite")));

    const privateResponse = await privateApp.fetch(
      request("/api/private/overview"),
      createEnv(),
      ctx,
    );
    const publicResponse = await publicApp.fetch(
      request("/demo/site"),
      createEnv(),
      ctx,
    );
    const apiResponse = await apiApp.fetch(
      request("/sites/site-1/overview"),
      createEnv({
        id: "site-1",
        teamId: "team-1",
        name: "API Site",
        domain: "api.test",
        publicEnabled: 0,
        publicSlug: null,
        createdAt: 1,
        updatedAt: 2,
      }),
      ctx,
    );

    await expect(privateResponse.json()).resolves.toEqual({
      id: "private-site",
    });
    expect(resolvePrivateSiteForSession).toHaveBeenCalledWith(
      expect.any(Request),
      expect.any(Object),
      new URL("https://app.test/api/private/overview"),
      session,
    );
    await expect(publicResponse.json()).resolves.toEqual({ slug: "demo" });
    await expect(apiResponse.json()).resolves.toEqual({
      id: "site-1",
      teamId: "team-1",
      name: "API Site",
      domain: "api.test",
      publicEnabled: 0,
      publicSlug: null,
      createdAt: 1,
      updatedAt: 2,
    });
  });

  it("passes through site resolver response failures", async () => {
    vi.mocked(resolvePrivateSiteForSession).mockResolvedValueOnce(
      new Response("private-denied", { status: 403 }),
    );
    vi.mocked(fetchPublicSite).mockResolvedValueOnce(
      new Response("public-missing", { status: 404 }),
    );
    const privateApp = createPrivateSiteApp(() => Response.json({ ok: true }));
    const publicApp = createApp(resolvePublicSiteMiddleware(), () =>
      Response.json({ ok: true }),
    );

    const privateResponse = await privateApp.fetch(
      request("/api/private/overview"),
      createEnv(),
      ctx,
    );
    const publicResponse = await publicApp.fetch(
      request("/demo/site"),
      createEnv(),
      ctx,
    );

    expect(privateResponse.status).toBe(403);
    await expect(privateResponse.text()).resolves.toBe("private-denied");
    expect(publicResponse.status).toBe(404);
    await expect(publicResponse.text()).resolves.toBe("public-missing");
  });

  it("returns not found when API site context is absent or inaccessible", async () => {
    const app = new Hono<AppEnv>();
    app.use("/sites/:siteId/*", resolveApiSiteMiddleware());
    app.get("/sites/:siteId/overview", () => Response.json({ ok: true }));

    const response = await app.fetch(
      request("/sites/site-1/overview"),
      createEnv(),
      ctx,
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "site_not_found" },
    });
  });

  it("returns not found when API site lookup misses", async () => {
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("apiPrincipal", principal);
      await next();
    });
    app.use("/sites/:siteId/*", resolveApiSiteMiddleware());
    app.get("/sites/:siteId/overview", () => Response.json({ ok: true }));

    const response = await app.fetch(
      request("/sites/site-1/overview"),
      createEnv(null),
      ctx,
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "site_not_found" },
    });
  });

  it("matches the legacy API site row through a typed D1 lookup", async () => {
    const database = createMigratedDatabase();
    try {
      database
        .prepare(
          "INSERT INTO users (id,email,name,username) VALUES ('owner-1','owner@example.test','Owner','owner')",
        )
        .run();
      database
        .prepare(
          "INSERT INTO teams (id,name,slug,owner_user_id) VALUES ('team-1','Team','team','owner-1')",
        )
        .run();
      database
        .prepare(
          "INSERT INTO sites (id,team_id,name,domain,public_slug) VALUES ('site-1','team-1','Site','site.test','public-site')",
        )
        .run();
      const legacyRow = database
        .prepare(
          `SELECT id,team_id AS teamId,name,domain,
                  public_enabled AS publicEnabled,
                  public_slug AS publicSlug,
                  created_at AS createdAt,updated_at AS updatedAt
           FROM sites WHERE id=? AND team_id=? LIMIT 1`,
        )
        .get("site-1", "team-1");
      const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
      const app = new Hono<AppEnv>();
      app.use("*", async (c, next) => {
        c.set("apiPrincipal", principal);
        await next();
      });
      app.use("/sites/:siteId/*", resolveApiSiteMiddleware());
      app.get("/sites/:siteId/overview", (c) => c.json(c.get("apiSite")));

      const response = await app.fetch(
        request("/sites/site-1/overview"),
        {
          DB: createSqliteD1Database(database, trace),
        } as unknown as Env,
        ctx,
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(legacyRow);
      expect(trace.preparedSql).toHaveLength(1);
      expect(trace.bindings[0]).toEqual(["site-1", "team-1", 1]);
    } finally {
      database.close();
    }
  });

  it("returns not found when API site ID is missing or outside key access", async () => {
    const missingIdApp = new Hono<AppEnv>();
    missingIdApp.use("*", async (c, next) => {
      c.set("apiPrincipal", principal);
      await next();
    });
    missingIdApp.use("*", resolveApiSiteMiddleware());
    missingIdApp.get("*", () => Response.json({ ok: true }));

    const deniedApp = new Hono<AppEnv>();
    deniedApp.use("*", async (c, next) => {
      c.set("apiPrincipal", { ...principal, siteIds: ["other-site"] });
      await next();
    });
    deniedApp.use("/sites/:siteId/*", resolveApiSiteMiddleware());
    deniedApp.get("/sites/:siteId/overview", () => Response.json({ ok: true }));

    const missingIdResponse = await missingIdApp.fetch(
      request("/overview"),
      createEnv(),
      ctx,
    );
    const deniedResponse = await deniedApp.fetch(
      request("/sites/site-1/overview"),
      createEnv(),
      ctx,
    );

    expect(missingIdResponse.status).toBe(404);
    expect(deniedResponse.status).toBe(404);
  });

  it("enforces team ownership, decoding, and passthrough in resolveApiAnalyticsSiteMiddleware", async () => {
    const database = createMigratedDatabase();
    try {
      database.exec(`
        INSERT INTO users (id, email, name, username) VALUES
          ('owner-1', 'owner1@example.test', 'Owner 1', 'owner1'),
          ('owner-2', 'owner2@example.test', 'Owner 2', 'owner2');
        INSERT INTO teams (id, name, slug, owner_user_id) VALUES
          ('team-1', 'Team 1', 'team-1', 'owner-1'),
          ('team-2', 'Team 2', 'team-2', 'owner-2');
        INSERT INTO sites (id, team_id, name, domain) VALUES
          ('site-1', 'team-1', 'Team 1 Site', 'team1.test'),
          ('site encoded', 'team-1', 'Encoded Site', 'encoded.test'),
          ('site-2', 'team-2', 'Team 2 Site', 'team2.test');
      `);
      const sqliteEnv = {
        DB: createSqliteD1Database(database),
      } as unknown as Env;

      const createAnalyticsApp = (apiPrincipal: ApiKeyPrincipal) => {
        const app = new Hono<AppEnv>();
        app.use("*", async (c, next) => {
          c.set("apiPrincipal", apiPrincipal);
          await next();
        });
        app.use("/*", resolveApiAnalyticsSiteMiddleware());
        app.post("/sites/:siteId/analytics/overview", (c) =>
          c.json({ site: c.get("apiSite") }),
        );
        app.get("/sites/:siteId/saved-filters", (c) =>
          c.json({ passthrough: true, site: c.get("apiSite") ?? null }),
        );
        app.post("/team/analytics/overview", (c) =>
          c.json({ passthrough: true, site: c.get("apiSite") ?? null }),
        );
        return app;
      };

      const fullKeyApp = createAnalyticsApp({ ...principal, siteIds: [] });
      const restrictedKeyApp = createAnalyticsApp({
        ...principal,
        siteIds: ["site-1"],
      });

      const ownResponse = await fullKeyApp.fetch(
        request("/sites/site-1/analytics/overview", { method: "POST" }),
        sqliteEnv,
        ctx,
      );
      expect(ownResponse.status).toBe(200);
      await expect(ownResponse.json()).resolves.toMatchObject({
        site: { id: "site-1", teamId: "team-1", name: "Team 1 Site" },
      });

      const crossTeamResponse = await fullKeyApp.fetch(
        request("/sites/site-2/analytics/overview", { method: "POST" }),
        sqliteEnv,
        ctx,
      );
      expect(crossTeamResponse.status).toBe(404);
      await expect(crossTeamResponse.json()).resolves.toMatchObject({
        error: { code: "site_not_found" },
      });

      const restrictedDeniedResponse = await restrictedKeyApp.fetch(
        request("/sites/site%20encoded/analytics/overview", { method: "POST" }),
        sqliteEnv,
        ctx,
      );
      expect(restrictedDeniedResponse.status).toBe(404);
      await expect(restrictedDeniedResponse.json()).resolves.toMatchObject({
        error: { code: "site_not_found" },
      });

      const encodedResponse = await fullKeyApp.fetch(
        request("/sites/site%20encoded/analytics/overview", { method: "POST" }),
        sqliteEnv,
        ctx,
      );
      expect(encodedResponse.status).toBe(200);
      await expect(encodedResponse.json()).resolves.toMatchObject({
        site: { id: "site encoded", teamId: "team-1", name: "Encoded Site" },
      });

      const malformedResponse = await fullKeyApp.fetch(
        request("/sites/%E0%A4%A/analytics/overview", { method: "POST" }),
        sqliteEnv,
        ctx,
      );
      expect(malformedResponse.status).toBe(404);
      await expect(malformedResponse.json()).resolves.toMatchObject({
        error: { code: "site_not_found" },
      });

      const teamPathResponse = await fullKeyApp.fetch(
        request("/team/analytics/overview", { method: "POST" }),
        sqliteEnv,
        ctx,
      );
      expect(teamPathResponse.status).toBe(200);
      await expect(teamPathResponse.json()).resolves.toEqual({
        passthrough: true,
        site: null,
      });

      const nonAnalyticsSitePathResponse = await fullKeyApp.fetch(
        request("/sites/site-2/saved-filters", { method: "GET" }),
        sqliteEnv,
        ctx,
      );
      expect(nonAnalyticsSitePathResponse.status).toBe(200);
      await expect(nonAnalyticsSitePathResponse.json()).resolves.toEqual({
        passthrough: true,
        site: null,
      });
    } finally {
      database.close();
    }
  });

  it("wraps responses with dashboard cache middleware", async () => {
    const app = createApp(
      dashboardCacheMiddleware({ ttlSeconds: 30 }),
      () => new Response("cached"),
    );

    const response = await app.fetch(
      request("/api/private/overview"),
      createEnv(),
      ctx,
    );

    await expect(response.text()).resolves.toBe("cached");
    expect(withDashboardCache).toHaveBeenCalledWith(
      ctx,
      new URL("https://app.test/api/private/overview"),
      expect.any(Function),
      { ttlSeconds: 30 },
    );
  });

  it("does not mutate realtime websocket response headers", async () => {
    const app = createApp(apiNoCacheMiddleware(), () =>
      responseWithThrowingHeaderSet(),
    );

    const response = await app.fetch(
      request("/api/private/realtime/ws?siteId=site-1", {
        headers: { upgrade: "websocket" },
      }),
      createEnv(),
      ctx,
    );

    await expect(response.text()).resolves.toBe("upgraded");
  });
});

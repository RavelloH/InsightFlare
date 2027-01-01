// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  handleNotificationEmailPreviewAdmin,
  handleNotificationPreferences,
  handleNotificationRead,
  handleNotificationRulePreviewAdmin,
  handleNotifications,
  handleNotificationsReadAll,
} from "@/lib/edge/admin/notifications/handler";
import { handleReleasesCompareRequest } from "@/lib/edge/admin/system/releases-compare";
import {
  handleAuthMeAdmin,
  handleUsersAdmin,
} from "@/lib/edge/admin/users/handlers";
import { handleAdminWs } from "@/lib/edge/admin/ws";
import {
  handleLegacyAuthLogin,
  handleLegacyAuthLogout,
} from "@/lib/edge/auth/legacy-auth";
import { handleMapRelayRequest } from "@/lib/edge/resources/map-relay";
import { privateAdminRoutes } from "@/lib/hono/routes/private/admin";
import { privateNotificationRoutes } from "@/lib/hono/routes/private/notifications";
import { privateRealtimeRoutes } from "@/lib/hono/routes/private/realtime";
import { privateReleaseRoutes } from "@/lib/hono/routes/private/releases";
import { privateSessionRoutes } from "@/lib/hono/routes/private/session";
import { publicResourceRoutes } from "@/lib/hono/routes/public/resources";
import { publicSessionRoutes } from "@/lib/hono/routes/public/session";
import { wellKnownRoutes } from "@/lib/hono/routes/well-known";
vi.mock("@/lib/edge/admin/ws", () => ({
  handleAdminWs: vi.fn(),
}));
vi.mock("@/lib/edge/resources/map-relay", () => ({
  handleMapRelayRequest: vi.fn(),
}));
vi.mock("@/lib/edge/admin/users/handlers", () => ({
  handleAuthMeAdmin: vi.fn(),
  handleUsersAdmin: vi.fn(),
}));
vi.mock("@/lib/edge/admin/notifications/handler", () => ({
  handleNotificationEmailPreviewAdmin: vi.fn(),
  handleNotificationPreferences: vi.fn(),
  handleNotificationRead: vi.fn(),
  handleNotificationRulePreviewAdmin: vi.fn(),
  handleNotifications: vi.fn(),
  handleNotificationsReadAll: vi.fn(),
}));
vi.mock("@/lib/edge/auth/legacy-auth", () => ({
  handleLegacyAuthLogin: vi.fn(),
  handleLegacyAuthLogout: vi.fn(),
}));
vi.mock("@/lib/edge/admin/system/releases-compare", () => ({
  handleReleasesCompareRequest: vi.fn(),
}));
const env = { DB: {} };
function request(path: string, init?: RequestInit) {
  return new Request(`https://app.test${path}`, init);
}
describe("thin Hono route modules", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(handleAdminWs).mockResolvedValue(new Response("ws"));
    vi.mocked(handleMapRelayRequest).mockResolvedValue(new Response("map"));
    vi.mocked(handleLegacyAuthLogin).mockResolvedValue(new Response("login"));
    vi.mocked(handleLegacyAuthLogout).mockResolvedValue(new Response("logout"));
    vi.mocked(handleAuthMeAdmin).mockResolvedValue(new Response("me"));
    vi.mocked(handleNotifications).mockResolvedValue(
      new Response("notifications"),
    );
    vi.mocked(handleNotificationPreferences).mockResolvedValue(
      new Response("preferences"),
    );
    vi.mocked(handleNotificationRead).mockResolvedValue(new Response("read"));
    vi.mocked(handleNotificationsReadAll).mockResolvedValue(
      new Response("read-all"),
    );
    vi.mocked(handleNotificationEmailPreviewAdmin).mockResolvedValue(
      new Response("preview"),
    );
    vi.mocked(handleNotificationRulePreviewAdmin).mockResolvedValue(
      new Response("rule-preview"),
    );
    vi.mocked(handleReleasesCompareRequest).mockResolvedValue(
      new Response("release"),
    );
  });

  it("forwards public session, private realtime, resource, and release routes to edge handlers", async () => {
    await publicSessionRoutes.fetch(
      request("/", { method: "POST" }),
      env as never,
    );
    await publicSessionRoutes.fetch(
      request("/", { method: "DELETE" }),
      env as never,
    );
    await privateRealtimeRoutes.fetch(request("/ws"), env as never);
    await privateReleaseRoutes.fetch(request("/compare"), env as never);
    await publicResourceRoutes.fetch(
      request("/map/v1/styles/light/style.json"),
      env as never,
    );

    expect(handleAdminWs).toHaveBeenCalledTimes(1);
    expect(handleLegacyAuthLogin).toHaveBeenCalled();
    expect(handleLegacyAuthLogout).toHaveBeenCalled();
    expect(handleReleasesCompareRequest).toHaveBeenCalledWith(
      expect.any(Request),
      env,
    );
    expect(handleMapRelayRequest).toHaveBeenCalledWith(
      expect.any(Request),
      env,
    );
  });

  it("returns not found from private wildcard routes", async () => {
    vi.mocked(handleUsersAdmin).mockResolvedValue(new Response("me"));

    const sessionMiss = await privateSessionRoutes.fetch(
      request("/missing"),
      env as never,
    );
    const realtimeMiss = await privateRealtimeRoutes.fetch(
      request("/missing"),
      env as never,
    );
    const releasesMiss = await privateReleaseRoutes.fetch(
      request("/missing"),
      env as never,
    );

    expect(sessionMiss.status).toBe(404);
    expect(realtimeMiss.status).toBe(404);
    expect(releasesMiss.status).toBe(404);
  });

  it("forwards private session and notification routes", async () => {
    await privateSessionRoutes.fetch(request("/"), env as never);
    await privateNotificationRoutes.fetch(request("/"), env as never);
    await privateNotificationRoutes.fetch(
      request("/preferences"),
      env as never,
    );
    await privateNotificationRoutes.fetch(
      request("/preferences", { method: "PATCH" }),
      env as never,
    );
    await privateNotificationRoutes.fetch(
      request("/message-1", { method: "PATCH" }),
      env as never,
    );
    await privateNotificationRoutes.fetch(
      request("/", { method: "PATCH" }),
      env as never,
    );

    expect(handleAuthMeAdmin).toHaveBeenCalled();
    expect(handleNotifications).toHaveBeenCalled();
    expect(handleNotificationPreferences).toHaveBeenCalledTimes(2);
    expect(handleNotificationRead).toHaveBeenCalledWith(
      expect.any(Request),
      env,
      "message-1",
    );
    expect(handleNotificationsReadAll).toHaveBeenCalled();
  }, 10_000);

  it("forwards public session and canonical private admin notification preview", async () => {
    await publicSessionRoutes.fetch(
      request("/", { method: "POST" }),
      env as never,
    );
    await publicSessionRoutes.fetch(
      request("/", { method: "DELETE" }),
      env as never,
    );
    await privateAdminRoutes.fetch(
      request("/notification-email-preview"),
      env as never,
    );
    await privateAdminRoutes.fetch(
      request("/notification-rules/preview"),
      env as never,
    );

    expect(handleLegacyAuthLogin).toHaveBeenCalled();
    expect(handleLegacyAuthLogout).toHaveBeenCalled();
    expect(handleNotificationEmailPreviewAdmin).toHaveBeenCalledTimes(1);
    expect(handleNotificationRulePreviewAdmin).toHaveBeenCalled();
  });

  it("does not forward the removed private admin notification preview alias", async () => {
    const response = await privateAdminRoutes.fetch(
      request("/notifications/email-preview"),
      env as never,
    );

    expect(response.status).toBe(404);
    expect(handleNotificationEmailPreviewAdmin).not.toHaveBeenCalled();
  });

  it("serves well-known routes directly from the thin route module", async () => {
    const openapiHead = await wellKnownRoutes.fetch(
      request("/.well-known/openapi.json", { method: "HEAD" }),
      env as never,
    );
    const openapi = await wellKnownRoutes.fetch(
      request("/.well-known/openapi.json", {
        headers: { "x-forwarded-host": "api.example.test" },
      }),
      env as never,
    );
    const index = await wellKnownRoutes.fetch(
      request("/.well-known/api-operations.json"),
      env as never,
    );
    expect(index.status).toBe(200);
    const indexText = await index.text();
    expect(indexText.length).toBeLessThan(60000);
    const operations = JSON.parse(indexText).operations;
    const overview = operations.find(
      (op: { id: string }) => op.id === "site.analytics.overview",
    );
    expect(overview).toMatchObject({
      method: "POST",
      scopes: ["analytics:read"],
      batchEligible: true,
    });
    expect(operations.length).toBeGreaterThan(70);
    for (const op of operations) {
      const response = await wellKnownRoutes.fetch(
        request(op.schema),
        env as never,
      );
      expect(response.status, op.id).toBe(200);
      const document = (await response.json()) as Record<string, unknown>;
      const walk = (node: unknown) => {
        if (!node || typeof node !== "object") return;
        if (
          "$ref" in node &&
          typeof node.$ref === "string" &&
          node.$ref.startsWith("#/")
        ) {
          const ref = node.$ref
            .slice(2)
            .split("/")
            .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
          const value = ref.reduce<unknown>(
            (obj, key) =>
              obj && typeof obj === "object"
                ? (obj as Record<string, unknown>)[key]
                : undefined,
            document,
          );
          expect(value, op.id + " " + node.$ref).toBeDefined();
        }
        Object.values(node).forEach(walk);
      };
      walk(document);
    }
    const missing = await wellKnownRoutes.fetch(
      request("/.well-known/api-operations/not-found.json"),
      env as never,
    );
    expect(missing.status).toBe(404);
    const skillsHead = await wellKnownRoutes.fetch(
      request("/.well-known/skills.json", { method: "HEAD" }),
      env as never,
    );
    const skills = await wellKnownRoutes.fetch(
      request("/.well-known/skills.json"),
      env as never,
    );
    const skillIndex = await wellKnownRoutes.fetch(
      request("/.well-known/skills/index.json"),
      env as never,
    );
    expect(skillIndex.status).toBe(200);
    const skillDirectory = (await skillIndex.json()) as {
      skills: { id: string; href: string }[];
    };
    expect(skillDirectory.skills.map(({ id }) => id).sort()).toEqual(
      [
        "connect_and_authorize",
        "service_health",
        "team_usage",
        "site_inventory",
        "project_inventory_and_management",
        "site_traffic_overview",
        "team_traffic_overview",
        "site_traffic_comparison",
        "team_traffic_comparison",
        "site_traffic_segmentation",
        "team_traffic_segmentation",
        "page_referrer_and_filter_exploration",
        "performance_analysis",
        "event_analysis",
        "revenue_analysis",
        "attribution_analysis",
        "path_analysis",
        "event_schema_exploration",
        "funnel_analysis_and_management",
        "goal_analysis_and_management",
        "custom_analysis_management",
        "site_annotation_management",
        "retention_analysis",
        "visitor_and_session_investigation",
        "realtime_monitoring",
        "saved_filter_inspection",
        "site_management",
        "site_settings_management",
        "batch_reporting",
        "tracker_installation_and_ingestion",
        "scoped_visit_scalars",
      ].sort(),
    );
    for (const entry of skillDirectory.skills) {
      const response = await wellKnownRoutes.fetch(
        request(entry.href),
        env as never,
      );
      expect(response.status, entry.id).toBe(200);
      expect(await response.json(), entry.id).toMatchObject({
        id: entry.id,
        api: { id: entry.id },
      });
    }
    const noApiSkill = await wellKnownRoutes.fetch(
      request("/.well-known/skills/dashboard_creation.json"),
      env as never,
    );
    expect(noApiSkill.status).toBe(404);
    const securityHead = await wellKnownRoutes.fetch(
      request("/.well-known/security.txt", { method: "HEAD" }),
      env as never,
    );
    const security = await wellKnownRoutes.fetch(
      request("/.well-known/security.txt"),
      env as never,
    );
    const changePassword = await wellKnownRoutes.fetch(
      request("/.well-known/change-password"),
      env as never,
    );
    const health = await wellKnownRoutes.fetch(
      request("/.well-known/health"),
      env as never,
    );
    const publicMiss = await publicSessionRoutes.fetch(
      request("/missing"),
      env as never,
    );

    expect(openapiHead.status).toBe(200);
    expect(
      ((await openapi.json()) as { servers: Array<{ url: string }> }).servers[0]
        ?.url,
    ).toBe("https://app.test");
    expect(skillsHead.status).toBe(200);
    expect(skills.headers.get("content-type")).toContain("application/json");
    expect(skills.headers.get("access-control-allow-origin")).toBe("*");
    expect(skills.headers.get("cache-control")).toContain("max-age=3600");
    expect(await skills.text()).toContain("InsightFlare");
    expect(securityHead.status).toBe(200);
    expect(await security.text()).toContain("Contact:");
    expect(changePassword.status).toBe(302);
    expect(changePassword.headers.get("location")).toBe("/app");
    expect(health.status).toBe(302);
    expect(health.headers.get("location")).toBe("/healthz");
    expect(publicMiss.status).toBe(404);
  });

  it("ignores spoofed forwarded headers across all well-known endpoints and prevents skills.json injection", async () => {
    const spoofedHeaders = {
      "x-forwarded-host": "untrusted.example",
      "x-forwarded-proto": "http",
    };

    const openapi = await wellKnownRoutes.fetch(
      new Request("https://app.example.com/.well-known/openapi.json", {
        headers: spoofedHeaders,
      }),
      env as never,
    );
    expect(openapi.status).toBe(200);
    expect(
      ((await openapi.json()) as { servers: Array<{ url: string }> }).servers[0]
        ?.url,
    ).toBe("https://app.example.com");

    const operation = await wellKnownRoutes.fetch(
      new Request(
        "https://app.example.com/.well-known/api-operations/site.analytics.overview.json",
        { headers: spoofedHeaders },
      ),
      env as never,
    );
    expect(operation.status).toBe(200);
    expect(
      ((await operation.json()) as { servers: Array<{ url: string }> })
        .servers[0]?.url,
    ).toBe("https://app.example.com");

    const skills = await wellKnownRoutes.fetch(
      new Request("https://app.example.com/.well-known/skills.json", {
        headers: {
          "x-forwarded-host": 'untrusted.example","injected":true,"x":"',
          "x-forwarded-proto": "https",
        },
      }),
      env as never,
    );
    expect(skills.status).toBe(200);
    const parsedSkills = JSON.parse(await skills.text()) as {
      baseUrl: string;
      injected?: unknown;
    };
    expect(parsedSkills.baseUrl).toBe("https://app.example.com");
    expect(parsedSkills.injected).toBeUndefined();

    const changePassword = await wellKnownRoutes.fetch(
      new Request("https://app.example.com/.well-known/change-password", {
        headers: spoofedHeaders,
      }),
      env as never,
    );
    expect(changePassword.status).toBe(302);
    expect(changePassword.headers.get("location")).toBe("/app");

    const health = await wellKnownRoutes.fetch(
      new Request("https://app.example.com/.well-known/health", {
        headers: spoofedHeaders,
      }),
      env as never,
    );
    expect(health.status).toBe(302);
    expect(health.headers.get("location")).toBe("/healthz");
  });

  it("defers OpenAPI loading on cold HEAD and non-.json misses and shares one build across concurrent first GETs", async () => {
    const expectedJsonHeaders = {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=3600, s-maxage=3600",
      "access-control-allow-origin": "*",
    };

    const actualSpec = (
      await vi.importActual<{
        default: { paths: Record<string, unknown> };
      }>("../../../../docs/openapi.json")
    ).default;

    let importCount = 0;
    let importGate: { promise: Promise<void>; resolve: () => void } | null =
      null;
    const entriesSpy = vi.spyOn(Object, "entries");
    const buildCount = () =>
      entriesSpy.mock.calls.filter(([arg]) => arg === actualSpec.paths).length;

    vi.resetModules();
    vi.doMock("../../../../docs/openapi.json", async () => {
      importCount += 1;
      if (importGate) {
        await importGate.promise;
      }
      return { default: actualSpec };
    });

    try {
      const { wellKnownRoutes: coldWellKnownRoutes } =
        await import("@/lib/hono/routes/well-known");

      expect(importCount).toBe(0);
      expect(buildCount()).toBe(0);

      const headResponse = await coldWellKnownRoutes.fetch(
        request("/.well-known/openapi.json", { method: "HEAD" }),
        env as never,
      );
      expect(headResponse.status).toBe(200);
      expect(await headResponse.text()).toBe("");
      for (const [header, value] of Object.entries(expectedJsonHeaders)) {
        expect(headResponse.headers.get(header)).toBe(value);
      }
      expect(importCount).toBe(0);
      expect(buildCount()).toBe(0);

      const nonJsonResponses = await Promise.all([
        coldWellKnownRoutes.fetch(
          request("/.well-known/api-operations/site.analytics.overview"),
          env as never,
        ),
        coldWellKnownRoutes.fetch(
          request("/.well-known/api-operations/site.analytics.overview.txt"),
          env as never,
        ),
      ]);
      for (const response of nonJsonResponses) {
        expect(response.status).toBe(404);
      }
      expect(importCount).toBe(0);
      expect(buildCount()).toBe(0);

      let resolveGate!: () => void;
      const promise = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
      importGate = { promise, resolve: resolveGate };

      const concurrentGets = Promise.all([
        coldWellKnownRoutes.fetch(
          new Request("https://lazy-a.example.test/.well-known/openapi.json", {
            headers: {
              "x-forwarded-host": "untrusted.example",
              "x-forwarded-proto": "http",
            },
          }),
          env as never,
        ),
        coldWellKnownRoutes.fetch(
          new Request("https://lazy-b.example.test/.well-known/openapi.json", {
            headers: {
              "x-forwarded-host": "untrusted.example",
              "x-forwarded-proto": "http",
            },
          }),
          env as never,
        ),
        coldWellKnownRoutes.fetch(
          request("/.well-known/api-operations.json"),
          env as never,
        ),
        coldWellKnownRoutes.fetch(
          new Request(
            "https://ops.example.test/.well-known/api-operations/site.analytics.overview.json",
            {
              headers: {
                "x-forwarded-host": "untrusted.example",
                "x-forwarded-proto": "http",
              },
            },
          ),
          env as never,
        ),
      ]);

      await vi.waitFor(() => {
        expect(importCount).toBe(1);
      });
      expect(buildCount()).toBe(0);

      importGate.resolve();
      const [specResponseA, specResponseB, indexResponse, operationResponse] =
        await concurrentGets;

      expect(importCount).toBe(1);
      expect(buildCount()).toBe(1);

      for (const response of [
        specResponseA,
        specResponseB,
        indexResponse,
        operationResponse,
      ]) {
        expect(response.status).toBe(200);
        for (const [header, value] of Object.entries(expectedJsonHeaders)) {
          expect(response.headers.get(header)).toBe(value);
        }
      }

      const specBodyA = (await specResponseA.json()) as {
        servers: Array<{ url: string }>;
      };
      expect(specBodyA.servers[0]?.url).toBe("https://lazy-a.example.test");

      const specBodyB = (await specResponseB.json()) as {
        servers: Array<{ url: string }>;
      };
      expect(specBodyB.servers[0]?.url).toBe("https://lazy-b.example.test");

      const indexBody = (await indexResponse.json()) as {
        operations: Array<{ id: string }>;
      };
      expect(
        indexBody.operations.some((op) => op.id === "site.analytics.overview"),
      ).toBe(true);

      const operationBody = (await operationResponse.json()) as {
        servers: Array<{ url: string }>;
      };
      expect(operationBody.servers[0]?.url).toBe("https://ops.example.test");
    } finally {
      importGate?.resolve();
      entriesSpy.mockRestore();
      vi.doUnmock("../../../../docs/openapi.json");
      vi.resetModules();
    }
  });
});

// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InvocationMetricsPoint } from "@/lib/edge/analytics-engine/invocation-schema";
import { registerInvocationMetrics } from "@/lib/edge/analytics-engine/invocation-writer";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";
import type * as AnalyticsModule from "@/lib/mcp/analytics";
import { createMcpFailureLogger, mcp } from "@/lib/mcp/server";
import type * as SiteResourceModule from "@/lib/mcp/site-resource";
import { toolsForUser } from "@/lib/mcp/user-dispatch";
import {
  GrantAccessResolver,
  type ResolvedGrantAccess,
} from "@/lib/oauth/grant-access";
import type { UserOAuthIdentity, UserOAuthStore } from "@/lib/oauth/user-store";

const { executeAnalyticsMock, readTrackingSettingsMock } = vi.hoisted(() => ({
  executeAnalyticsMock: vi.fn(),
  readTrackingSettingsMock: vi.fn(),
}));

vi.mock("@/lib/mcp/analytics", async (importOriginal) => {
  const actual = await importOriginal<typeof AnalyticsModule>();
  return {
    ...actual,
    toolsFor: () => executeAnalyticsMock,
  };
});

vi.mock("@/lib/mcp/site-resource", async (importOriginal) => {
  const actual = await importOriginal<typeof SiteResourceModule>();
  return {
    ...actual,
    readTrackingSettings: readTrackingSettingsMock,
  };
});

const identity: UserOAuthIdentity = {
  kind: "oauth-user",
  grantId: "grant-1",
  userId: "user-1",
  version: 1,
  resource: "https://analytics.example.com/mcp",
  scopes: ["analytics:read", "tracking:read", "analysis:read"],
  protocolScopes: ["analytics:read", "tracking:read", "analysis:read"],
  authorizationModel: "dynamic",
  accessMode: "all",
  permissionCeiling: ["analytics:read", "tracking:read", "analysis:read"],
};

const resolvedPrincipal: ResolvedGrantAccess = {
  kind: "oauth",
  grantId: "grant-1",
  userId: "user-1",
  teamId: "team-1",
  siteIds: ["site-1"],
  scopes: ["analytics:read", "tracking:read", "analysis:read"],
};

function makeResolver(): GrantAccessResolver {
  return {
    resolveSite: vi.fn().mockResolvedValue(resolvedPrincipal),
  } as unknown as GrantAccessResolver;
}

describe("verify_tracking observability", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    executeAnalyticsMock.mockReset();
    readTrackingSettingsMock.mockReset();
    readTrackingSettingsMock.mockResolvedValue({ data: { enabled: true } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs mcp.verify_tracking.analytics_unavailable and returns unavailable on non-abort query errors without leaking raw exception text in record.logs or AE", async () => {
    const bearer = "Bearer secret_bearer_token_verify_tracking";
    const clientSecret = "cs_verify_tracking_secret_999";
    const syntheticMarker = "VERIFY_TRACKING_SYNTHETIC_MARKER_5512";
    const causeMarker = "VERIFY_TRACKING_CAUSE_LEAK_USER_ID";
    const rawError = new Error(
      `D1 DB is overloaded for ${bearer} client_secret=${clientSecret} ${syntheticMarker}`,
      { cause: new Error(`cause detail ${causeMarker}`) },
    );
    rawError.stack = `Error: ${rawError.message}\n    at leakFrame (https://private.example/verify?secret=${clientSecret}:9:2)\n    at toolsForUser (file:///app/src/lib/mcp/user-dispatch.ts:485:27)`;
    executeAnalyticsMock.mockRejectedValueOnce(rawError);

    const points: InvocationMetricsPoint[] = [];
    const pending: Promise<unknown>[] = [];
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
      waitUntil: (work) => pending.push(work),
    });
    const env = {
      INVOCATION_METRICS: {
        writeDataPoint: (point: InvocationMetricsPoint) => {
          points.push(point);
        },
      },
    } as Env;
    registerInvocationMetrics(env, logger);
    logger.setRouteKey("api:/mcp");

    const controller = new AbortController();
    const execute = toolsForUser(
      env,
      identity,
      makeResolver(),
      controller.signal,
      "https://analytics.example.com",
    );

    const result = (await runWithInvocationLogger(logger, () =>
      execute("verify_tracking", {
        subject: { type: "site", id: "site-1" },
      }),
    )) as { recentAnalyticsStatus: string; recentAnalytics: unknown };

    expect(result.recentAnalyticsStatus).toBe("unavailable");
    expect(result.recentAnalytics).toBeNull();

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    expect(snapshot.safeErrors).toEqual([]);
    expect(snapshot.errorDiagnostics).toBeUndefined();

    const record = logger.emit();
    await Promise.all(pending);

    const warnEvent = record.logs.find(
      (event) =>
        event.level === "warn" &&
        event.message === "mcp.verify_tracking.analytics_unavailable",
    );
    expect(warnEvent).toBeDefined();
    expect(warnEvent?.data).toMatchObject({
      tool: "verify_tracking",
      errorName: "Error",
      errorMessage: "Database overloaded",
      errorCode: "temporarily_unavailable",
    });

    // Neither ordinary record.logs nor Analytics Engine points leak raw exception text, stack, cause, or secrets.
    const serializedLogs = JSON.stringify(record.logs);
    const serializedPoint = JSON.stringify(points[0]);
    for (const secret of [
      bearer,
      clientSecret,
      syntheticMarker,
      causeMarker,
      "private.example",
      rawError.message,
    ]) {
      expect(serializedLogs).not.toContain(secret);
      expect(serializedPoint).not.toContain(secret);
    }
  });

  it("classifies inaccessible verify_tracking site denial as warn/mcp.client_rejected while preserving the public unavailable response", async () => {
    const resolveSiteSpy = vi
      .spyOn(GrantAccessResolver.prototype, "resolveSite")
      .mockResolvedValueOnce(null);

    const points: InvocationMetricsPoint[] = [];
    const pending: Promise<unknown>[] = [];
    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
      waitUntil: (work) => pending.push(work),
    });
    const env = {
      INVOCATION_METRICS: {
        writeDataPoint: (point: InvocationMetricsPoint) => {
          points.push(point);
        },
      },
    } as Env;
    registerInvocationMetrics(env, logger);
    logger.setRouteKey("api:/mcp");

    const accessToken = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq";
    const issuer = "https://analytics.example.com";
    const store = {
      db: {} as UserOAuthStore["db"],
      epoch: "epoch-1",
      authenticate: vi.fn().mockResolvedValue(identity),
    } as unknown as UserOAuthStore;

    const version = "2026-07-28";
    const request = new Request(`${issuer}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
        "Mcp-Method": "tools/call",
        "Mcp-Protocol-Version": version,
        "Mcp-Name": "verify_tracking",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "verify_tracking",
          arguments: { subject: { type: "site", id: "inaccessible-site" } },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
              name: "observability-test",
              version: "1.0.0",
            },
          },
        },
      }),
    });

    const response = await mcp(
      request,
      env,
      store,
      issuer,
      createMcpFailureLogger(logger),
    );

    expect(resolveSiteSpy).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result?: { isError?: boolean; content?: { text?: string }[] };
    };
    expect(body.result?.isError).toBe(true);
    const payload = JSON.parse(body.result?.content?.[0]?.text ?? "{}") as {
      code?: string;
    };
    expect(payload.code).toBe("unavailable");

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    expect(snapshot.safeErrors).toEqual([]);
    expect(snapshot.errorDiagnostics).toBeUndefined();

    const record = logger.emit();
    await Promise.all(pending);

    const warnEvents = record.logs.filter(
      (event) =>
        event.level === "warn" && event.message === "mcp.client_rejected",
    );
    expect(warnEvents).toHaveLength(1);
    expect(warnEvents[0]?.data).toMatchObject({
      tool: "verify_tracking",
      errorCode: "permission_denied",
      stage: "authorization",
    });
    expect(record.logs.some((event) => event.level === "error")).toBe(false);
    expect(points[0]?.blobs[11]).toBe("");
  });

  it("rethrows abort errors without logging mcp.verify_tracking.analytics_unavailable", async () => {
    const controller = new AbortController();
    const abortError = new Error("request_cancelled");
    executeAnalyticsMock.mockImplementationOnce(async () => {
      controller.abort();
      throw abortError;
    });

    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
    });
    const execute = toolsForUser(
      {} as Env,
      identity,
      makeResolver(),
      controller.signal,
      "https://analytics.example.com",
    );

    await expect(
      runWithInvocationLogger(logger, () =>
        execute("verify_tracking", {
          subject: { type: "site", id: "site-1" },
        }),
      ),
    ).rejects.toThrow("request_cancelled");

    const record = logger.build();
    expect(
      record.logs.some(
        (event) =>
          event.message === "mcp.verify_tracking.analytics_unavailable",
      ),
    ).toBe(false);
  });
});

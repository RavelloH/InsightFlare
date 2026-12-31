// @vitest-environment node
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InvocationMetricsPoint } from "@/lib/edge/analytics-engine/invocation-schema";
import { registerInvocationMetrics } from "@/lib/edge/analytics-engine/invocation-writer";
import { createInvocationLogger } from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";
import { integrations } from "@/lib/hono/routes/integrations";
import type { AppEnv } from "@/lib/hono/types";

const { readInstanceMock, oauthEndpointMock } = vi.hoisted(() => ({
  readInstanceMock: vi.fn(),
  oauthEndpointMock: vi.fn(),
}));

vi.mock("@/lib/oauth/instance", () => ({
  instanceSettings: vi.fn(),
  readInstance: readInstanceMock,
}));

vi.mock("@/lib/oauth/http", () => ({
  oauthEndpoint: oauthEndpointMock,
}));

const ORIGIN = "https://analytics.example.com";

function createTestHarness() {
  const points: InvocationMetricsPoint[] = [];
  const pending: Promise<unknown>[] = [];
  const logger = createInvocationLogger({
    source: "worker",
    trigger: "request",
    waitUntil: (work) => pending.push(work),
  });
  const env = {
    DB: {} as D1Database,
    INVOCATION_METRICS: {
      writeDataPoint: (point: InvocationMetricsPoint) => {
        points.push(point);
      },
    },
  } as Env;
  registerInvocationMetrics(env, logger);

  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("observabilityLogger", logger);
    await next();
  });
  app.route("/", integrations);

  return {
    app,
    env,
    logger,
    points,
    async emit() {
      const record = logger.emit();
      await Promise.all(pending);
      return { record, point: points[0]! };
    },
  };
}

describe("integrations route error instrumentation", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    readInstanceMock.mockReset();
    oauthEndpointMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs integrations.unhandled_error and populates errorDiagnostics on simulated D1 overload in an OAuth route", async () => {
    readInstanceMock.mockResolvedValue({
      publicOrigin: ORIGIN,
      epoch: "epoch-1",
    });
    const d1Overload = new Error("D1 DB is overloaded: retry later");
    d1Overload.stack =
      "Error: D1 DB is overloaded: retry later\n    at oauthEndpoint (file:///app/src/lib/hono/routes/integrations.ts:115:18)";
    oauthEndpointMock.mockRejectedValue(d1Overload);

    const { app, env, logger, emit } = createTestHarness();
    logger.setRouteKey("api:/oauth/token");

    const response = await app.fetch(
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code&code=abc",
      }),
      env,
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "temporarily_unavailable" });

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    expect(snapshot.safeErrors).toEqual([
      {
        category: "application",
        code: "integrations_unhandled_error",
        operation: "integrations.route",
        severity: "error",
      },
    ]);
    expect(snapshot.errorDiagnostics?.errors).toHaveLength(1);
    expect(snapshot.errorDiagnostics?.errors[0]).toMatchObject({
      category: "application",
      code: "integrations_unhandled_error",
      operation: "integrations.route",
      name: "Error",
      message: "Database overloaded",
      messageRedacted: true,
      stack: [
        {
          file: "src/lib/hono/routes/integrations.ts",
          line: 115,
          column: 18,
        },
      ],
    });

    const { record, point } = await emit();
    const errorLog = record.logs.find(
      (event) =>
        event.level === "error" &&
        event.message === "integrations.unhandled_error",
    );
    expect(errorLog).toBeDefined();
    expect(errorLog?.data).toMatchObject({
      route: "/oauth/token",
      errorName: "Error",
      errorMessage: "D1 DB is overloaded: retry later",
    });
    expect(point.blobs[11]).toBe("integrations_unhandled_error");
    expect(point.blobs[12]).toBe("integrations.route");
  });

  it("redacts bearer tokens, client secrets, and raw exception text from Analytics Engine errorDiagnostics", async () => {
    const bearer = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.SECRET_TOKEN";
    const clientSecret = "cs_live_SUPER_SECRET_CLIENT_VALUE_987654";
    const rawText = `D1 DB is overloaded while verifying ${bearer} and client_secret=${clientSecret}`;
    readInstanceMock.mockResolvedValue({
      publicOrigin: ORIGIN,
      epoch: "epoch-1",
    });
    oauthEndpointMock.mockRejectedValue(new Error(rawText));

    const { app, env, logger, emit } = createTestHarness();
    logger.setRouteKey("api:/oauth/token");

    const response = await app.fetch(
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: {
          authorization: bearer,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: `client_secret=${clientSecret}`,
      }),
      env,
    );

    expect(response.status).toBe(503);

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    const serializedDiagnostics = JSON.stringify(snapshot.errorDiagnostics);
    expect(serializedDiagnostics).not.toContain(bearer);
    expect(serializedDiagnostics).not.toContain("SECRET_TOKEN");
    expect(serializedDiagnostics).not.toContain(clientSecret);
    expect(serializedDiagnostics).not.toContain(rawText);

    const { point } = await emit();
    const serializedPoint = JSON.stringify(point);
    expect(serializedPoint).not.toContain(bearer);
    expect(serializedPoint).not.toContain("SECRET_TOKEN");
    expect(serializedPoint).not.toContain(clientSecret);
    expect(serializedPoint).not.toContain(rawText);
  });
});

// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InvocationMetricsPoint } from "@/lib/edge/analytics-engine/invocation-schema";
import { registerInvocationMetrics } from "@/lib/edge/analytics-engine/invocation-writer";
import { createInvocationLogger } from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";
import { createMcpFailureLogger, mcp } from "@/lib/mcp/server";
import type { UserOAuthIdentity, UserOAuthStore } from "@/lib/oauth/user-store";

const { executeToolMock } = vi.hoisted(() => ({
  executeToolMock: vi.fn(),
}));

vi.mock("@/lib/mcp/user-dispatch", () => ({
  toolsForUser: () => executeToolMock,
}));

const ISSUER = "https://analytics.example.com";
const RESOURCE = `${ISSUER}/mcp`;
const ACCESS_TOKEN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq";

function makeStore(
  scopes: string[],
  authorizationModel: "dynamic" | "legacy" = "legacy",
): UserOAuthStore {
  const identity: UserOAuthIdentity = {
    kind: "oauth-user",
    grantId: "grant-1",
    userId: "user-1",
    version: 1,
    resource: RESOURCE,
    scopes,
    protocolScopes: scopes,
    authorizationModel,
    accessMode: "all",
    permissionCeiling: scopes,
  };
  return {
    db: {} as UserOAuthStore["db"],
    epoch: "epoch-1",
    authenticate: vi.fn().mockResolvedValue(identity),
  } as unknown as UserOAuthStore;
}

function makeRpcRequest(method: string, params: Record<string, unknown>) {
  const version = "2026-07-28";
  return new Request(RESOURCE, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${ACCESS_TOKEN}`,
      "Mcp-Method": method,
      "Mcp-Protocol-Version": version,
      ...(params.name ? { "Mcp-Name": String(params.name) } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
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
}

function makeLoggerFixture() {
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
  return {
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

describe("MCP server failure instrumentation", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    executeToolMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs mcp.tool.failed at error level and records mcp_tool_failed for temporarily_unavailable and unexpected Error", async () => {
    for (const [label, thrown, expectedCode] of [
      [
        "temporarily_unavailable",
        new Error("D1 DB is overloaded"),
        "temporarily_unavailable",
      ],
      [
        "unexpected Error",
        new Error("unexpected internal explosion"),
        "unavailable",
      ],
    ] as const) {
      executeToolMock.mockRejectedValueOnce(thrown);
      const { env, logger, emit } = makeLoggerFixture();
      const store = makeStore(["analytics:read"]);

      const response = await mcp(
        makeRpcRequest("tools/call", {
          name: "get_context",
          arguments: {},
        }),
        env,
        store,
        ISSUER,
        createMcpFailureLogger(logger),
      );

      expect(response.status, label).toBe(200);
      const body = (await response.json()) as {
        result?: { isError?: boolean; content?: { text?: string }[] };
      };
      expect(body.result?.isError, label).toBe(true);
      const payload = JSON.parse(body.result?.content?.[0]?.text ?? "{}") as {
        code?: string;
      };
      expect(payload.code, label).toBe(expectedCode);

      const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
      expect(snapshot.safeErrors, label).toEqual([
        {
          category: "application",
          code: "mcp_tool_failed",
          operation: "mcp.tool",
          severity: "error",
        },
      ]);
      expect(snapshot.errorDiagnostics?.errors, label).toHaveLength(1);
      expect(snapshot.errorDiagnostics?.errors[0], label).toMatchObject({
        category: "application",
        code: "mcp_tool_failed",
        operation: "mcp.tool",
      });

      const { record, point } = await emit();
      const errorEvents = record.logs.filter(
        (event) =>
          event.level === "error" && event.message === "mcp.tool.failed",
      );
      expect(errorEvents, label).toHaveLength(1);
      expect(errorEvents[0]?.data, label).toMatchObject({
        tool: "get_context",
        errorCode: expectedCode,
        stage: "tool_execution",
        errorName: "Error",
      });
      expect(point.blobs[11], label).toBe("mcp_tool_failed");
      expect(point.blobs[12], label).toBe("mcp.tool");
    }
  });

  it("logs client validation failures (invalid_params) at warn level with zero safeErrors or errorDiagnostics", async () => {
    const { env, logger, emit } = makeLoggerFixture();
    const store = makeStore(["analytics:read"]);

    const response = await mcp(
      makeRpcRequest("tools/call", {
        name: "query",
        arguments: { type: "traffic" },
      }),
      env,
      store,
      ISSUER,
      createMcpFailureLogger(logger),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result?: { isError?: boolean; content?: { text?: string }[] };
    };
    expect(body.result?.isError).toBe(true);
    const payload = JSON.parse(body.result?.content?.[0]?.text ?? "{}") as {
      code?: string;
    };
    expect(payload.code).toBe("invalid_params");

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    expect(snapshot.safeErrors).toEqual([]);
    expect(snapshot.errorDiagnostics).toBeUndefined();

    const { record } = await emit();
    const warnEvents = record.logs.filter(
      (event) =>
        event.level === "warn" && event.message === "mcp.client_rejected",
    );
    expect(warnEvents).toHaveLength(1);
    expect(warnEvents[0]?.data).toMatchObject({
      tool: "query",
      errorCode: "invalid_params",
      stage: "input_validation",
    });
    expect(record.logs.some((event) => event.level === "error")).toBe(false);
  });

  it("logs insufficient_scope denials at warn level with zero safeErrors or errorDiagnostics", async () => {
    const { env, logger, emit } = makeLoggerFixture();
    const store = makeStore(["analytics:read"], "legacy");

    const response = await mcp(
      makeRpcRequest("tools/call", {
        name: "get_record",
        arguments: { type: "session" },
      }),
      env,
      store,
      ISSUER,
      createMcpFailureLogger(logger),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: "insufficient_scope",
    });

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    expect(snapshot.safeErrors).toEqual([]);
    expect(snapshot.errorDiagnostics).toBeUndefined();

    const { record } = await emit();
    const warnEvents = record.logs.filter(
      (event) =>
        event.level === "warn" && event.message === "mcp.client_rejected",
    );
    expect(warnEvents).toHaveLength(1);
    expect(warnEvents[0]?.data).toMatchObject({
      tool: "get_record",
      errorCode: "insufficient_scope",
      stage: "authorization",
    });
    expect(record.logs.some((event) => event.level === "error")).toBe(false);
  });

  it("redacts bearer tokens, client secrets, and raw exception text from Analytics Engine errorDiagnostics for mcp.tool.failed", async () => {
    const bearer = `Bearer ${ACCESS_TOKEN}`;
    const clientSecret = "cs_secret_MCP_TOOL_TEST_TOKEN_42";
    const rawText = `D1 DB is overloaded for ${bearer} secret=${clientSecret} raw_marker=LEAKED_TEXT`;
    executeToolMock.mockRejectedValueOnce(new Error(rawText));

    const { env, logger, emit } = makeLoggerFixture();
    const store = makeStore(["analytics:read"]);

    const response = await mcp(
      makeRpcRequest("tools/call", {
        name: "get_context",
        arguments: {},
      }),
      env,
      store,
      ISSUER,
      createMcpFailureLogger(logger),
    );
    expect(response.status).toBe(200);

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    const serializedDiagnostics = JSON.stringify(snapshot.errorDiagnostics);
    expect(serializedDiagnostics).not.toContain(ACCESS_TOKEN);
    expect(serializedDiagnostics).not.toContain(clientSecret);
    expect(serializedDiagnostics).not.toContain("LEAKED_TEXT");

    const { point } = await emit();
    const serializedPoint = JSON.stringify(point);
    expect(serializedPoint).not.toContain(ACCESS_TOKEN);
    expect(serializedPoint).not.toContain(clientSecret);
    expect(serializedPoint).not.toContain("LEAKED_TEXT");
  });
});

// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InvocationMetricsPoint } from "@/lib/edge/analytics-engine/invocation-schema";
import { registerInvocationMetrics } from "@/lib/edge/analytics-engine/invocation-writer";
import { createInvocationLogger } from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";
import { executeMcpQueryBatch } from "@/lib/mcp/analytics";
import { runAnnotation } from "@/lib/mcp/annotation-resource";
import {
  classifyMcpFailure,
  mcpErrorCode,
  mcpResourceNotFoundError,
  throwMcpAnalyticsError,
} from "@/lib/mcp/errors";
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

  it("classifies object-level permission denial (Error('denied')) as warn/mcp.client_rejected while preserving the indistinguishable unavailable response", async () => {
    executeToolMock.mockRejectedValueOnce(new Error("denied"));
    const { env, logger, emit } = makeLoggerFixture();
    const store = makeStore(["analytics:read", "tracking:read"]);

    const response = await mcp(
      makeRpcRequest("tools/call", {
        name: "verify_tracking",
        arguments: { subject: { type: "site", id: "inaccessible-site" } },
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
    // Public response stays indistinguishable from other unavailable resources.
    expect(payload.code).toBe("unavailable");

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    expect(snapshot.safeErrors).toEqual([]);
    expect(snapshot.errorDiagnostics).toBeUndefined();

    const { record, point } = await emit();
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
    expect(point.blobs[11]).toBe("");
  });

  it("classifies tool-thrown invalid_input as warn/mcp.client_rejected with zero safeErrors or errorDiagnostics", async () => {
    executeToolMock.mockRejectedValueOnce(new Error("invalid_input"));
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
    const body = (await response.json()) as {
      result?: { isError?: boolean; content?: { text?: string }[] };
    };
    expect(body.result?.isError).toBe(true);
    const payload = JSON.parse(body.result?.content?.[0]?.text ?? "{}") as {
      code?: string;
    };
    expect(payload.code).toBe("invalid_input");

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
      tool: "get_context",
      errorCode: "invalid_input",
      stage: "tool_execution",
    });
    expect(record.logs.some((event) => event.level === "error")).toBe(false);
  });

  it("redacts bearer tokens, client secrets, and arbitrary exception message/stack/cause from both record.logs and Analytics Engine for mcp.tool.failed", async () => {
    const bearer = `Bearer ${ACCESS_TOKEN}`;
    const clientSecret = "cs_secret_MCP_TOOL_TEST_TOKEN_42";
    const syntheticMarker = "SYNTHETIC_MCP_MARKER_LEAKED_TEXT";
    const causeMarker = "MCP_CAUSE_PRIVATE_USER_DATA";
    const rawText = `D1 DB is overloaded for ${bearer} secret=${clientSecret} raw_marker=${syntheticMarker}`;
    const thrown = new Error(rawText, {
      cause: new Error(`inner detail ${causeMarker}`),
    });
    thrown.stack = `Error: ${rawText}\n    at leakFrame (https://private.example/mcp?secret=${clientSecret}:12:3)\n    at mcp (file:///app/src/lib/mcp/server.ts:311:28)`;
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
    expect(response.status).toBe(200);

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    expect(snapshot.safeErrors).toEqual([
      {
        category: "application",
        code: "mcp_tool_failed",
        operation: "mcp.tool",
        severity: "error",
      },
    ]);
    const serializedDiagnostics = JSON.stringify(snapshot.errorDiagnostics);
    for (const secret of [
      ACCESS_TOKEN,
      clientSecret,
      syntheticMarker,
      causeMarker,
      "private.example",
    ]) {
      expect(serializedDiagnostics).not.toContain(secret);
    }

    const { record, point } = await emit();
    const serializedLogs = JSON.stringify(record.logs);
    const serializedPoint = JSON.stringify(point);
    for (const secret of [
      ACCESS_TOKEN,
      clientSecret,
      syntheticMarker,
      causeMarker,
      "private.example",
    ]) {
      expect(serializedLogs).not.toContain(secret);
      expect(serializedPoint).not.toContain(secret);
    }
    const errorEvent = record.logs.find(
      (event) => event.level === "error" && event.message === "mcp.tool.failed",
    );
    expect(errorEvent?.data).toMatchObject({
      tool: "get_context",
      errorCode: "temporarily_unavailable",
      stage: "tool_execution",
      errorName: "Error",
      errorMessage: "Database overloaded",
    });
  });

  it("classifies an absent annotation lookup as warn/mcp.client_rejected while keeping public unavailable semantics", async () => {
    const emptyDb = {
      prepare: () => ({
        bind: () => ({
          first: async () => null,
        }),
      }),
    } as unknown as Env["DB"];

    executeToolMock.mockImplementationOnce(async () =>
      runAnnotation(
        { DB: emptyDb } as Env,
        "get_resource",
        { id: "missing-annotation-id" },
        { siteId: "site-1", canManage: false },
      ),
    );

    const { env, logger, emit } = makeLoggerFixture();
    const store = makeStore(["analytics:read", "analysis:read"]);

    const response = await mcp(
      makeRpcRequest("tools/call", {
        name: "get_resource",
        arguments: {
          subject: { type: "site", id: "site-1" },
          type: "annotation",
          id: "missing-annotation-id",
        },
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
    expect(payload.code).toBe("unavailable");

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    expect(snapshot.safeErrors).toEqual([]);
    expect(snapshot.errorDiagnostics).toBeUndefined();

    const { record, point } = await emit();
    const warnEvents = record.logs.filter(
      (event) =>
        event.level === "warn" && event.message === "mcp.client_rejected",
    );
    expect(warnEvents).toHaveLength(1);
    expect(warnEvents[0]?.data).toMatchObject({
      tool: "get_resource",
      errorCode: "resource_not_found",
      stage: "tool_execution",
    });
    expect(record.logs.some((event) => event.level === "error")).toBe(false);
    expect(point.blobs[11]).toBe("");
  });

  it("keeps throwMcpAnalyticsError not-found/capability-denied as warn while internal failures stay error", () => {
    const capture = (fn: () => never) => {
      try {
        fn();
      } catch (error) {
        return error;
      }
      throw new Error("expected throw");
    };

    const notFoundErr = capture(() =>
      throwMcpAnalyticsError({
        kind: "not-found",
        resource: "site",
      }),
    );
    expect(mcpErrorCode(notFoundErr)).toBe("unavailable");
    expect(classifyMcpFailure(notFoundErr, mcpErrorCode(notFoundErr))).toEqual({
      errorCode: "resource_not_found",
      stage: "tool_execution",
      severity: "warn",
    });

    const deniedErr = capture(() =>
      throwMcpAnalyticsError({
        kind: "capability-denied",
        capability: "analytics.read",
      }),
    );
    expect(mcpErrorCode(deniedErr)).toBe("unavailable");
    expect(classifyMcpFailure(deniedErr, mcpErrorCode(deniedErr))).toEqual({
      errorCode: "permission_denied",
      stage: "authorization",
      severity: "warn",
    });

    const internalErr = capture(() =>
      throwMcpAnalyticsError({
        kind: "internal",
        operation: "overview",
      }),
    );
    expect(mcpErrorCode(internalErr)).toBe("unavailable");
    expect(classifyMcpFailure(internalErr, mcpErrorCode(internalErr))).toEqual({
      errorCode: "unavailable",
      stage: "tool_execution",
      severity: "error",
    });
  });

  it("reports genuine query_batch item operational failures without leaking user input, duplicate reports, or reporting user/domain faults", async () => {
    const { logger, emit } = makeLoggerFixture();
    const failureLogger = createMcpFailureLogger(logger);
    const secretUserQueryId = "user_secret_query_id_99";
    const secretRawMessage = "SYNTHETIC_BATCH_SECRET_TOKEN_LEAK";
    const baseQuery = {
      subject: { type: "site" as const, id: "site-1" },
      type: "traffic" as const,
      view: "summary" as const,
      timeRange: { kind: "preset" as const, preset: "last_7_days" as const },
    };

    const batchResult = await executeMcpQueryBatch(
      {
        queries: [
          { ...baseQuery, id: secretUserQueryId },
          { ...baseQuery, id: "denied_item" },
          { ...baseQuery, id: "missing_item" },
          { ...baseQuery, id: "invalid_filter_item" },
          { ...baseQuery, id: "cancelled_item" },
        ],
      },
      async (q) => {
        if (q.id === secretUserQueryId) {
          throw new Error(`D1 DB is overloaded: ${secretRawMessage}`);
        }
        if (q.id === "denied_item") throw new Error("denied");
        if (q.id === "missing_item") throw mcpResourceNotFoundError();
        if (q.id === "invalid_filter_item") throw new Error("invalid_filter");
        throw new Error("request_cancelled");
      },
      new AbortController().signal,
      Date.now(),
      failureLogger,
    );

    expect(batchResult.partial).toBe(true);
    expect(batchResult.results).toHaveLength(5);
    expect(batchResult.results[0]).toMatchObject({
      id: secretUserQueryId,
      ok: false,
      error: "temporarily_unavailable",
    });
    expect(batchResult.results[1]).toMatchObject({
      id: "denied_item",
      ok: false,
      error: "unavailable",
    });
    expect(batchResult.results[2]).toMatchObject({
      id: "missing_item",
      ok: false,
      error: "unavailable",
    });

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    expect(snapshot.safeErrors).toEqual([
      {
        category: "application",
        code: "mcp_tool_failed",
        operation: "mcp.tool",
        severity: "error",
      },
    ]);

    const { record, point } = await emit();
    const errorEvents = record.logs.filter(
      (event) => event.level === "error" && event.message === "mcp.tool.failed",
    );
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]?.data).toMatchObject({
      tool: "query_batch",
      errorCode: "temporarily_unavailable",
      stage: "tool_execution",
      errorName: "Error",
      errorMessage: "Database overloaded",
    });
    expect(record.logs.some((event) => event.level === "warn")).toBe(false);

    const serializedLogs = JSON.stringify(record.logs);
    const serializedDiagnostics = JSON.stringify(snapshot.errorDiagnostics);
    const serializedPoint = JSON.stringify(point);
    for (const forbidden of [secretUserQueryId, secretRawMessage]) {
      expect(serializedLogs).not.toContain(forbidden);
      expect(serializedDiagnostics).not.toContain(forbidden);
      expect(serializedPoint).not.toContain(forbidden);
    }
  });

  it("reports scheduler-stopped query_batch deadline_exceeded once without duplicates", async () => {
    const { logger, emit } = makeLoggerFixture();
    const failureLogger = createMcpFailureLogger(logger);
    const baseQuery = {
      subject: { type: "site" as const, id: "site-1" },
      type: "traffic" as const,
      view: "summary" as const,
      timeRange: { kind: "preset" as const, preset: "last_7_days" as const },
    };

    const batchResult = await executeMcpQueryBatch(
      {
        queries: [
          { ...baseQuery, id: "item_1" },
          { ...baseQuery, id: "item_2" },
        ],
      },
      async () => ({ ok: true }),
      new AbortController().signal,
      Date.now() - 60_000,
      failureLogger,
    );

    expect(batchResult.partial).toBe(true);
    expect(batchResult.results).toEqual([
      expect.objectContaining({
        id: "item_1",
        ok: false,
        error: "deadline_exceeded",
      }),
      expect.objectContaining({
        id: "item_2",
        ok: false,
        error: "deadline_exceeded",
      }),
    ]);

    const { record } = await emit();
    const errorEvents = record.logs.filter(
      (event) => event.level === "error" && event.message === "mcp.tool.failed",
    );
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]?.data).toMatchObject({
      tool: "query_batch",
      errorCode: "deadline_exceeded",
      stage: "tool_execution",
    });
  });

  it("normalizes unregistered JSON-RPC tools/call names to unknown so arbitrary client text is absent from ordinary invocation logs", async () => {
    const unknownToolName = "retired_demo_tool_secret_marker_99";
    const { env, logger, emit } = makeLoggerFixture();
    const store = makeStore(["analytics:read"]);

    const response = await mcp(
      makeRpcRequest("tools/call", {
        name: unknownToolName,
        arguments: {},
      }),
      env,
      store,
      ISSUER,
      createMcpFailureLogger(logger),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      error?: { code?: number; message?: string };
      result?: { isError?: boolean };
    };
    expect(body.error).toBeDefined();

    const snapshot = logger.snapshot({ includeErrorDiagnostics: true });
    expect(snapshot.safeErrors).toEqual([]);
    expect(snapshot.errorDiagnostics).toBeUndefined();

    const { record, point } = await emit();
    const warnEvents = record.logs.filter(
      (event) =>
        event.level === "warn" && event.message === "mcp.client_rejected",
    );
    expect(warnEvents).toHaveLength(1);
    expect(warnEvents[0]?.data).toEqual({
      tool: "unknown",
      errorCode: "protocol_error",
      stage: "protocol",
    });
    expect(record.logs.some((event) => event.level === "error")).toBe(false);
    expect(point.blobs[11]).toBe("");

    const serializedLogs = JSON.stringify(record.logs);
    const serializedPoint = JSON.stringify(point);
    expect(serializedLogs).not.toContain(unknownToolName);
    expect(serializedPoint).not.toContain(unknownToolName);
  });
});

import "@tanstack/react-start/server-only";

import { demoErr } from "@/lib/demo/realtime/envelope";
import { runDemoQuery } from "@/lib/demo/runtime/query-execution";
import type {
  FilterScope,
  QueryOperation,
} from "@/lib/edge/analytics/contract";
import { analyticsDiagnosticHeaders } from "@/lib/edge/analytics/providers/d1/internal/diagnostics";
import {
  getRequestId,
  jsonResponseWith,
  type ResponseContext,
  takeDeferredJsonResponsePayload,
} from "@/lib/response";
const PRIVATE_CACHE_HEADERS = {
  "cache-control": "private, no-store",
  vary: "authorization, cookie",
};
const PUBLIC_CACHE_HEADERS = {
  "cache-control": "public, max-age=300, s-maxage=300",
  "access-control-allow-origin": "*",
};
export interface DemoQueryRuntimeInput {
  readonly request: Request;
  readonly url: URL;
  readonly siteId: string;
  readonly publicQuery?: boolean;
  readonly context?: ResponseContext;
  /** Selected by the protocol adapter before the mock provider is invoked. */
  readonly operation?: QueryOperation;
  /** Resolved by the canonical query service before demo data generation. */
  readonly resolvedScope?: FilterScope;
  /** Canonical query values, including the request-fixed clock and evaluation range. */
  readonly canonicalQuery?: unknown;
}
const EMPTY_D1_DIAGNOSTICS = {
  rowsRead: 0,
  rowsReadAvailable: true,
};
function responseHeaders(
  publicQuery: boolean,
  success: boolean,
): Record<string, string> {
  const cacheHeaders =
    publicQuery && success ? PUBLIC_CACHE_HEADERS : PRIVATE_CACHE_HEADERS;
  return {
    ...cacheHeaders,
    ...analyticsDiagnosticHeaders("mock", EMPTY_D1_DIAGNOSTICS),
    "content-type": "application/json; charset=utf-8",
  };
}
export function createDemoQueryResponse(
  payload: unknown,
  status: number,
  publicQuery: boolean,
  context: ResponseContext,
): Response {
  try {
    return createDemoQueryResponseInternal(
      payload,
      status,
      publicQuery,
      context,
      false,
    );
  } catch (error) {
    // Internal provider payloads are not serialized until this boundary.
    // Keep malformed fixture output in the standard JSON error envelope.
    return createDemoQueryResponseInternal(
      demoErr(
        "internal_error",
        error instanceof Error ? error.message : "demo_query_error",
      ),
      500,
      publicQuery,
      context,
      false,
    );
  }
}

function createDemoQueryResponseInternal(
  payload: unknown,
  status: number,
  publicQuery: boolean,
  context: ResponseContext,
  deferJsonSerialization: boolean,
): Response {
  const body =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : { data: payload };
  return jsonResponseWith(
    { ...context, deferJsonSerialization },
    body,
    status,
    responseHeaders(publicQuery, status < 400),
  );
}
export interface DemoQueryPayloadResult {
  readonly payload: unknown;
  readonly status: number;
}
/**
 * Runs the existing demo generator at the server boundary. Keeping the
 * dispatcher import here prevents demo-only generators from entering the
 * production query adapters unless this runtime is actually selected.
 */
export async function executeDemoQuery(
  input: DemoQueryRuntimeInput,
): Promise<Response> {
  return executeDemoQueryInternal(input, false);
}

async function executeDemoQueryInternal(
  input: DemoQueryRuntimeInput,
  deferJsonSerialization: boolean,
): Promise<Response> {
  const { request, publicQuery = false } = input;
  const context: ResponseContext = input.context ?? {
    requestId: getRequestId(request),
  };
  const respond = (payload: unknown, status: number) =>
    createDemoQueryResponseInternal(
      payload,
      status,
      publicQuery,
      context,
      deferJsonSerialization,
    );
  return runDemoQuery(input, respond);
}
/**
 * Exposes the fixture result as provider data while keeping the legacy
 * response-producing entry point available to focused runtime tests.
 */
export async function executeDemoQueryPayload(
  input: DemoQueryRuntimeInput,
): Promise<DemoQueryPayloadResult> {
  // The canonical provider hands this payload to the HTTP adapter, which
  // serializes it once at the actual transport boundary. Never defer a
  // response that can be returned directly to a client.
  const result = await executeDemoQueryInternal(input, true);
  return {
    payload: takeDeferredJsonResponsePayload(result),
    status: result.status,
  };
}

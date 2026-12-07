import {
  demoBadRequest,
  demoErr,
  isErrorEnvelope,
} from "@/lib/demo/realtime/envelope";

import {
  demoQueryParameters,
  type DemoQueryParametersInput,
} from "./query-parameters";

export interface DemoQueryExecutionInput extends DemoQueryParametersInput {
  readonly request: Request;
}

function successStatus(request: Request, url: URL): number {
  if (request.method !== "POST") return 200;
  const lastPathSegment = url.pathname.split("/").filter(Boolean).at(-1);
  return lastPathSegment === "funnels" ||
    lastPathSegment === "goals" ||
    lastPathSegment === "saved-filters"
    ? 201
    : 200;
}
function requiresJsonBodyValidation(request: Request, url: URL): boolean {
  if (request.method !== "POST") return false;
  const last = url.pathname.split("/").filter(Boolean).at(-1);
  return last === "funnels" || last === "goals";
}
function unsupportedSavedFilterMethod(request: Request, url: URL): boolean {
  const marker = "/api/private/saved-filters";
  if (!url.pathname.startsWith(marker)) return false;
  const suffix = url.pathname.slice(marker.length).replace(/\/$/, "");
  const allowedMethods = suffix
    ? new Set(["GET", "PUT", "DELETE"])
    : new Set(["GET", "POST"]);
  return !allowedMethods.has(request.method);
}
async function requestBody(
  request: Request,
): Promise<
  { readonly valid: true; readonly body: unknown } | { valid: false }
> {
  if (request.method === "GET" || request.method === "HEAD") {
    return { valid: true, body: undefined };
  }
  try {
    const text = await request.clone().text();
    if (!text.trim()) {
      return request.method === "DELETE"
        ? { valid: true, body: undefined }
        : { valid: false };
    }
    return { valid: true, body: JSON.parse(text) as unknown };
  } catch {
    return { valid: false };
  }
}
/** Executes the same fixture query without an Edge-specific response dependency. */
export async function runDemoQuery<T>(
  input: DemoQueryExecutionInput,
  respond: (payload: unknown, status: number) => T,
): Promise<T> {
  const { request, url } = input;
  if (unsupportedSavedFilterMethod(request, url)) {
    return respond(demoErr("method_not_allowed", "Method Not Allowed"), 405);
  }
  const parsedBody = await requestBody(request);
  if (!parsedBody.valid && requiresJsonBodyValidation(request, url)) {
    return respond(demoBadRequest("Invalid JSON body"), 400);
  }
  const params = demoQueryParameters(input);
  if (!params)
    return respond(
      demoBadRequest("Canonical query is missing its time range"),
      400,
    );

  try {
    const { handleDemoRequest } = await import("@/lib/demo/runtime");
    const result = handleDemoRequest({
      path: url.pathname,
      method: request.method,
      params,
      body: parsedBody.valid ? parsedBody.body : undefined,
    });
    const status = isErrorEnvelope(result)
      ? result.error.code === "not_found"
        ? 404
        : result.error.code === "method_not_allowed"
          ? 405
          : 400
      : successStatus(request, url);
    return respond(result, status);
  } catch (error) {
    const message = error instanceof Error ? error.message : "demo_query_error";
    if (
      message === "filter_evaluation_range_unavailable" ||
      message === "filter_activity_limit_exceeded" ||
      message === "filter_sequence_match_limit_exceeded" ||
      message === "filter_sequence_work_limit_exceeded"
    ) {
      return respond(demoBadRequest(message), 400);
    }
    return respond(demoErr("internal_error", message), 500);
  }
}

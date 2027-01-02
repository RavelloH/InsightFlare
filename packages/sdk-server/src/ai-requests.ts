import {
  AI_REQUEST_ID_PATTERN,
  validAiRequestPath,
} from "@insightflare/sdk-core/ai-request-protocol";

import type { AiRequestInput, CollectAiRequestOptions } from "./index";
import { field, type PreparedItem, type Rejection } from "./transport";

const encoder = new TextEncoder();
const zonedTime = /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/u;
const crawlerCandidate =
  /bot|crawler|spider|anthropic|claude|perplexity|[-_]user|[-_]agent|[-_]search/iu;
const sensitivePath =
  /(?:^|\/)(?:api|admin|private|account|auth|login|logout|oauth|reset-password|_internal|_next|cdn-cgi|\.git|\.env)(?:\/|$)/iu;
const staticAsset =
  /\.(?:m?js|css|map|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf|mp[34]|webm|wav|zip)(?:$|\/)/iu;
const crawlerFile =
  /(?:^|\/)(?:robots\.txt|sitemap(?:[-_][\w-]+)?(?:\.[\w-]+)*\.xml|llms(?:-full)?\.txt)$/iu;
const documentType =
  /^(?:text\/(?:html|markdown|plain|xml)|application\/(?:pdf|xhtml\+xml|xml))$/iu;

export function prepareAIRequest(input: AiRequestInput): PreparedItem {
  const id =
    typeof input?.requestId === "string"
      ? input.requestId
      : crypto.randomUUID();
  const fail = (error: string) => ({ id, error });
  if (!input || typeof input !== "object") return fail("invalid_request");
  if (
    (input.requestId !== undefined && typeof input.requestId !== "string") ||
    !AI_REQUEST_ID_PATTERN.test(id)
  )
    return fail("invalid_request_id");
  if (typeof input.path !== "string" || !validAiRequestPath(input.path))
    return fail("invalid_path");
  if (
    !Number.isInteger(input.status) ||
    input.status < 100 ||
    input.status > 599
  )
    return fail("invalid_status");
  if (
    typeof input.userAgent !== "string" ||
    !input.userAgent.trim() ||
    input.userAgent.length > 1024 ||
    /[\p{Cc}\p{Cs}]/u.test(input.userAgent)
  )
    return fail("invalid_user_agent");
  const time = input.occurredAt;
  const occurredAt =
    time instanceof Date
      ? time.getTime()
      : typeof time === "string" && zonedTime.test(time)
        ? Date.parse(time)
        : (time ?? Date.now());
  if (
    typeof occurredAt !== "number" ||
    !Number.isSafeInteger(occurredAt) ||
    occurredAt <= 0
  )
    return fail("invalid_occurred_at");
  for (const value of [
    input.hostname,
    input.ip,
    input.method,
    input.contentType,
    input.cacheStatus,
  ])
    if (
      value !== undefined &&
      (typeof value !== "string" ||
        value.length > 255 ||
        /[\p{Cc}\p{Cs}]/u.test(value))
    )
      return fail("invalid_optional_field");
  for (const value of [input.responseBytes, input.durationMs])
    if (
      value !== undefined &&
      (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    )
      return fail("invalid_optional_field");

  const json = JSON.stringify({
    requestId: id,
    occurredAt,
    hostname: input.hostname,
    path: input.path,
    method: input.method,
    status: input.status,
    userAgent: input.userAgent,
    ip: input.ip,
    contentType: input.contentType,
    cacheStatus: input.cacheStatus,
    responseBytes: input.responseBytes,
    durationMs: input.durationMs,
  });
  return { id, json, bytes: encoder.encode(json).length };
}

export function captureAIRequest(
  request: Request,
  response: Response,
  options: CollectAiRequestOptions = {},
): AiRequestInput | null {
  try {
    if (request.method !== "GET" && request.method !== "HEAD") return null;
    const url = new URL(request.url);
    const decodedPath = decodeURIComponent(url.pathname);
    if (sensitivePath.test(decodedPath) || staticAsset.test(decodedPath))
      return null;
    const type = response.headers.get("content-type") ?? undefined;
    if (
      !crawlerFile.test(decodedPath) &&
      !documentType.test(type?.split(";")[0]?.trim() ?? "") &&
      !/\/(?:docs?|guides?|documentation)(?:\/|$)/iu.test(decodedPath)
    )
      return null;
    const userAgent = request.headers.get("user-agent") ?? "";
    if (
      !userAgent ||
      !(options.isCandidate?.(request) ?? crawlerCandidate.test(userAgent))
    )
      return null;
    const path = options.mapPath ? options.mapPath(url.pathname) : url.pathname;
    if (
      path === null ||
      !validAiRequestPath(path) ||
      sensitivePath.test(decodeURIComponent(path))
    )
      return null;
    return {
      requestId: options.requestId,
      occurredAt: options.occurredAt,
      hostname: url.hostname,
      path,
      method: request.method,
      userAgent,
      status: response.status,
      ip: options.trustedIp?.(request),
      contentType: type,
      cacheStatus: options.cacheStatus,
      durationMs: options.durationMs,
      responseBytes: options.responseBytes,
    };
  } catch {
    return null;
  }
}

export function confirmAIRequests(
  status: number,
  reply: unknown,
  ids: string[],
): Rejection[] | null {
  if (status !== 200 && status !== 202) return null;
  const data = field(reply, "data");
  const rows = field(data, "results");
  if (!Array.isArray(rows) || rows.length !== ids.length) return null;
  const counts = { accepted: 0, duplicate: 0, ignored: 0, rejected: 0 };
  const seen = new Set<number>();
  const rejected: Rejection[] = [];
  for (const row of rows as unknown[]) {
    const index = field(row, "index");
    const outcome = field(row, "status");
    const id = field(row, "requestId");
    if (
      typeof index !== "number" ||
      seen.has(index) ||
      typeof id !== "string" ||
      id !== ids[index] ||
      (outcome !== "accepted" &&
        outcome !== "duplicate" &&
        outcome !== "ignored" &&
        outcome !== "rejected")
    )
      return null;
    seen.add(index);
    counts[outcome]++;
    if (outcome === "rejected") {
      const code = field(row, "error");
      if (typeof code !== "string") return null;
      rejected.push({ id, code });
    }
  }
  if (
    Object.entries(counts).some(
      ([name, count]) => field(data, name) !== count,
    ) ||
    (status === 202) !== counts.accepted > 0 ||
    field(data, "durability") !==
      (counts.accepted || counts.duplicate ? "accepted" : "none")
  )
    return null;
  return rejected;
}

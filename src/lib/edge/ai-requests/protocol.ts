import {
  AI_REQUEST_ID_PATTERN,
  AI_REQUEST_LIMITS,
  validAiRequestPath as validPath,
} from "@insightflare/sdk-core/ai-request-protocol";

import {
  type AiRequestVerification,
  createAiIpVerifier,
  parseReportedAiIp,
} from "./network";

export const AI_REQUEST_SCOPE = "ai_requests:write";
export { AI_REQUEST_LIMITS, validPath };
export const HOUR_MS = 60 * 60 * 1000;
export const DEDUP_MS = 7 * 24 * HOUR_MS;

const encoder = new TextEncoder();

// Stable persisted IDs. Append new entries so historical IDs retain their meaning.
const anthropicNetwork = {
  url: "https://claude.com/crawling/bots.json",
  scope: "provider",
} as const;
const clients = [
  [1, "GPTBot", { url: "https://openai.com/gptbot.json", scope: "client" }],
  [
    2,
    "OAI-SearchBot",
    { url: "https://openai.com/searchbot.json", scope: "client" },
  ],
  [
    3,
    "ChatGPT-User",
    { url: "https://openai.com/chatgpt-user.json", scope: "client" },
  ],
  [4, "ClaudeBot", anthropicNetwork],
  [5, "Claude-SearchBot", anthropicNetwork],
  [6, "Claude-User", anthropicNetwork],
  [
    7,
    "PerplexityBot",
    { url: "https://www.perplexity.ai/perplexitybot.json", scope: "client" },
  ],
  [
    8,
    "Perplexity-User",
    { url: "https://www.perplexity.ai/perplexity-user.json", scope: "client" },
  ],
  [
    9,
    "Google-Agent",
    {
      url: "https://developers.google.com/static/crawling/ipranges/user-triggered-agents.json",
      scope: "client",
    },
  ],
] as const;

const clientMatchers = clients.map(([id, token, network]) => ({
  id,
  network,
  pattern: new RegExp("(?:^|[^a-z0-9_-])" + token + "(?=$|[^a-z0-9_-])", "iu"),
}));
const verifyIp = createAiIpVerifier();

export const AI_CLIENT_USER_AGENTS = clients.map(([, token]) => token);

export function classifyAiClient(userAgent: string) {
  return clientMatchers.find(({ pattern }) => pattern.test(userAgent));
}

const methods = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;
const contentTypes = [
  "html",
  "markdown",
  "pdf",
  "text",
  "xml",
  "json",
  "other",
] as const;
const cacheStatuses = [
  "HIT",
  "MISS",
  "BYPASS",
  "EXPIRED",
  "STALE",
  "REVALIDATED",
  "UPDATING",
  "DYNAMIC",
] as const;

export const AI_REQUEST_REASONS = [
  "invalid_request",
  "invalid_request_id",
  "invalid_hostname",
  "invalid_path",
  "invalid_status",
  "invalid_user_agent",
  "invalid_ip",
  "invalid_occurred_at",
  "occurred_at_out_of_range",
  "invalid_optional_field",
  "unknown_client",
  "excluded_path",
  "conflict",
] as const;
export type AiRequestReason = (typeof AI_REQUEST_REASONS)[number];
export const AI_REQUEST_OUTCOMES = [
  "accepted",
  "duplicate",
  "ignored",
  "rejected",
] as const;

export interface AiRequestResult {
  index: number;
  requestId: string | null;
  status: (typeof AI_REQUEST_OUTCOMES)[number];
  error?: AiRequestReason;
}

export interface RequestDimensions {
  hostname: string;
  clientId: number;
  verification: AiRequestVerification;
  status: number;
  method: number;
  contentType: number;
  cacheStatus: number;
}

export interface BufferedAiRequest extends RequestDimensions {
  path: string;
  responseBytes: number | null;
  durationMs: number | null;
}

export interface AiRequestCandidate {
  index: number;
  requestId: string;
  occurredAt: number | null;
  fingerprint: string;
  request: BufferedAiRequest | null;
  ignored?: "unknown_client" | "excluded_path";
}

export interface BufferInput {
  sitePk: number;
  generation: number;
  resetAt: number;
  receivedAt: number;
  candidates: AiRequestCandidate[];
}

export function occurredAtIsAllowed(
  occurredAt: number | null,
  receivedAt: number,
  resetAt: number,
): boolean {
  const effectiveTime = occurredAt ?? receivedAt;
  return (
    effectiveTime >= Math.max(receivedAt - DEDUP_MS, resetAt) &&
    effectiveTime <= receivedAt + 5 * 60_000
  );
}

export function skippedAiRequest(
  { index, requestId, occurredAt, ignored }: AiRequestCandidate,
  receivedAt: number,
  resetAt: number,
): AiRequestResult {
  return occurredAtIsAllowed(occurredAt, receivedAt, resetAt)
    ? { index, requestId, status: "ignored", error: ignored }
    : {
        index,
        requestId,
        status: "rejected",
        error: "occurred_at_out_of_range",
      };
}

export function hostname(value: string): string {
  if (!value || value.length > 255 || /[%/:\\?#@\s\p{Cc}]/u.test(value))
    return "";
  try {
    const host = new URL("https://" + value).hostname.replace(/\.$/u, "");
    if (
      host.length > 253 ||
      !host
        .split(".")
        .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    )
      return "";
    return host;
  } catch {
    return "";
  }
}

function occurrence(value: unknown): number | null | undefined {
  if (value === undefined) return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
    return value;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(
      value,
    )
  )
    return undefined;
  const date = Date.parse(value);
  if (!Number.isSafeInteger(date) || date <= 0) return undefined;
  // Date.parse normalizes invalid days such as February 30.
  const day = value.slice(0, 10);
  return new Date(day).toISOString().startsWith(day) ? date : undefined;
}

function metric(value: unknown): number | null | undefined {
  if (value === undefined) return null;
  // Bound each value so a full batch can be added exactly in both JS and SQLite.
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > Math.floor(Number.MAX_SAFE_INTEGER / AI_REQUEST_LIMITS.items)
  )
    return undefined;
  return Math.round(value);
}

function contentType(value: string): number {
  const mediaType = value.split(";")[0]?.trim().toLowerCase() ?? "";
  let group: (typeof contentTypes)[number] = "other";
  if (mediaType === "text/html" || mediaType === "application/xhtml+xml")
    group = "html";
  else if (mediaType === "text/markdown") group = "markdown";
  else if (mediaType === "application/pdf") group = "pdf";
  else if (mediaType === "text/plain") group = "text";
  else if (mediaType.endsWith("/xml") || mediaType.endsWith("+xml"))
    group = "xml";
  else if (mediaType === "application/json" || mediaType.endsWith("+json"))
    group = "json";
  return contentTypes.indexOf(group) + 1;
}

function optionalToken(value: unknown): string | null | undefined {
  if (value === undefined) return null;
  if (
    typeof value !== "string" ||
    value.length > 255 ||
    /[\p{Cc}\p{Cs}]/u.test(value)
  )
    return undefined;
  return value.trim();
}

type NormalizeResult =
  { candidate: AiRequestCandidate } | { result: AiRequestResult };
export async function normalizeAiRequest(
  input: unknown,
  index: number,
  policy: {
    defaultHostname: string;
    allowsHostname: (hostname: string) => boolean;
    preparePath: (path: string) => string | null;
  },
  key: CryptoKey,
): Promise<NormalizeResult> {
  const item = input as Record<string, unknown> | null;
  const requestId =
    typeof item?.requestId === "string" &&
    AI_REQUEST_ID_PATTERN.test(item.requestId)
      ? item.requestId
      : null;
  const reject = (error: AiRequestReason): NormalizeResult => ({
    result: { index, requestId, status: "rejected", error },
  });
  if (!item || typeof item !== "object" || Array.isArray(item))
    return reject("invalid_request");
  if (!requestId) return reject("invalid_request_id");

  const host =
    item.hostname === undefined
      ? policy.defaultHostname
      : typeof item.hostname === "string"
        ? hostname(item.hostname)
        : "";
  if (!host || !policy.allowsHostname(host)) return reject("invalid_hostname");

  const path = item.path;
  if (typeof path !== "string" || !validPath(path))
    return reject("invalid_path");
  const status = item.status;
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599
  )
    return reject("invalid_status");
  const userAgent = item.userAgent;
  if (
    typeof userAgent !== "string" ||
    !userAgent.trim() ||
    userAgent.length > 1024 ||
    /[\p{Cc}\p{Cs}]/u.test(userAgent)
  )
    return reject("invalid_user_agent");
  const ip = item.ip === undefined ? null : parseReportedAiIp(item.ip);
  if (item.ip !== undefined && !ip) return reject("invalid_ip");

  const occurredAt = occurrence(item.occurredAt);
  if (occurredAt === undefined) return reject("invalid_occurred_at");
  const responseBytes = metric(item.responseBytes);
  const durationMs = metric(item.durationMs);
  const methodValue = optionalToken(item.method);
  const contentTypeValue = optionalToken(item.contentType);
  const cacheValue = optionalToken(item.cacheStatus);
  if (
    responseBytes === undefined ||
    durationMs === undefined ||
    methodValue === undefined ||
    contentTypeValue === undefined ||
    cacheValue === undefined
  )
    return reject("invalid_optional_field");

  const method =
    methods.findIndex((value) => value === methodValue?.toUpperCase()) + 1;
  const cacheStatus =
    cacheStatuses.findIndex((value) => value === cacheValue?.toUpperCase()) + 1;
  const type = contentTypeValue ? contentType(contentTypeValue) : 0;
  const client = classifyAiClient(userAgent);
  const prepared = policy.preparePath(path);
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(
      JSON.stringify([
        host,
        path,
        occurredAt,
        status,
        method,
        type,
        cacheStatus,
        responseBytes,
        durationMs,
      ]),
    ),
  );
  const fingerprint = btoa(String.fromCharCode(...new Uint8Array(digest)));
  let request: BufferedAiRequest | null = null;
  if (client && prepared) {
    request = {
      hostname: host,
      path: prepared,
      clientId: client.id,
      verification: await verifyIp(client.network, ip),
      status,
      method,
      contentType: type,
      cacheStatus,
      responseBytes,
      durationMs,
    };
  }
  return {
    candidate: {
      index,
      requestId,
      occurredAt,
      fingerprint,
      request,
      ignored: request
        ? undefined
        : client
          ? "excluded_path"
          : "unknown_client",
    },
  };
}

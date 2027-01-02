import { readBoundedBody } from "@/lib/api-v1/application/request-budget";

import type { GroupedAiRequest } from "./blocks";
import { AI_REQUEST_VERIFICATION } from "./network";
import {
  AI_CLIENT_USER_AGENTS,
  classifyAiClient,
  hostname,
  HOUR_MS,
} from "./protocol";

const endpoint = "https://api.cloudflare.com/client/v4/graphql";
const responseLimit = 4 * 1024 * 1024;
const maxQueriesPerHour = 24;
const minimumWindow = 60_000;
// These are the Cloudflare AI Crawl Control IDs for clients in the shared registry.
const detectionClients = new Map([
  [123815556, 1],
  [33563875, 1],
  [126255384, 2],
  [33563986, 2],
  [132995013, 3],
  [33563857, 3],
  [33563859, 4],
  [33564301, 5],
  [33564303, 6],
  [33563889, 7],
  [33564371, 8],
]);
const required = [
  "datetimeHour",
  "clientRequestHTTPHost",
  "clientRequestPath",
  "edgeResponseStatus",
  "userAgent",
];

export interface CloudflareCapability {
  lookbackSeconds: number;
  maxWindowSeconds: number;
  maxGroups: number;
  bytes: boolean;
  detectionIds: boolean;
  sampleInterval: boolean;
}

export type CloudflareFailure =
  | "stale_binding"
  | "credentials"
  | "rate_limited"
  | "incompatible"
  | "upstream"
  | "truncated";
export class CloudflareSyncError extends Error {
  constructor(
    readonly code: CloudflareFailure,
    readonly retryAfterMs?: number,
  ) {
    super(code);
    this.name = "CloudflareSyncError";
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function positiveInteger(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : 0;
}

function metric(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function rateLimitError(response: Response, fallbackMs?: number) {
  const header = response.headers.get("retry-after");
  const milliseconds = /^\d+$/u.test(header ?? "")
    ? Number(header) * 1_000
    : Date.parse(header ?? "") - Date.now();
  return new CloudflareSyncError(
    "rate_limited",
    Number.isFinite(milliseconds) ? Math.max(60_000, milliseconds) : fallbackMs,
  );
}

type RequestOptions = { token: string; zoneId: string; fetcher?: typeof fetch };
async function graphQL(
  { token, zoneId, fetcher = fetch }: RequestOptions,
  selection: string,
) {
  if (!/^[a-f0-9]{32}$/iu.test(zoneId) || !token || /[\s\p{Cc}]/u.test(token))
    throw new CloudflareSyncError("credentials");
  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({
        query:
          "{ viewer { zones(filter: { zoneTag: " +
          JSON.stringify(zoneId) +
          " }) { " +
          selection +
          " } } }",
      }),
    });
  } catch {
    throw new CloudflareSyncError("upstream");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403)
      throw new CloudflareSyncError("credentials");
    if (response.status === 429) throw rateLimitError(response);
    throw new CloudflareSyncError("upstream");
  }
  let body: Record<string, unknown> | null;
  try {
    const bounded = await readBoundedBody(response, responseLimit);
    if (!bounded.ok)
      throw new CloudflareSyncError(
        bounded.reason === "too_large" ? "truncated" : "upstream",
      );
    body = object(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bounded.bytes),
      ),
    );
  } catch (error) {
    if (error instanceof CloudflareSyncError) throw error;
    throw new CloudflareSyncError("upstream");
  }
  if (!body) throw new CloudflareSyncError("upstream");
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    if (
      body.errors.some(
        (error) => object(object(error)?.extensions)?.code === "budget",
      )
    )
      throw rateLimitError(response, 5 * 60_000);
    throw new CloudflareSyncError("upstream");
  }
  const zones = object(object(body.data)?.viewer)?.zones;
  if (!Array.isArray(zones) || zones.length !== 1)
    throw new CloudflareSyncError("credentials");
  const zone = object(zones[0]);
  if (!zone) throw new CloudflareSyncError("upstream");
  return zone;
}

export async function getCloudflareCapability(
  options: RequestOptions,
): Promise<CloudflareCapability> {
  const zone = await graphQL(
    options,
    "settings { httpRequestsAdaptiveGroups { enabled availableFields maxPageSize maxNumberOfFields notOlderThan maxDuration } }",
  );
  const settings = object(object(zone.settings)?.httpRequestsAdaptiveGroups);
  const fields = new Set(
    Array.isArray(settings?.availableFields) ? settings.availableFields : [],
  );
  const supports = (name: string, prefix = "dimensions") =>
    fields.has(name) ||
    fields.has(prefix + "_" + name) ||
    fields.has(prefix + "." + name);
  const count = positiveInteger(settings?.maxNumberOfFields);
  const maxGroups = Math.min(positiveInteger(settings?.maxPageSize), 5_000);
  const lookbackSeconds = positiveInteger(settings?.notOlderThan);
  const maxWindowSeconds = positiveInteger(settings?.maxDuration);
  if (
    settings?.enabled !== true ||
    !maxGroups ||
    !lookbackSeconds ||
    !maxWindowSeconds ||
    (count > 0 && count < 6) ||
    !fields.has("count") ||
    required.some((field) => !supports(field))
  )
    throw new CloudflareSyncError("incompatible");
  let fieldBudget = count > 0 ? count - 6 : 3;
  const optional = (available: boolean) => {
    if (!available || fieldBudget <= 0) return false;
    fieldBudget--;
    return true;
  };
  return {
    lookbackSeconds,
    maxWindowSeconds,
    maxGroups,
    detectionIds: optional(supports("botDetectionIds")),
    bytes: optional(supports("edgeResponseBytes", "sum")),
    sampleInterval: optional(supports("sampleInterval", "avg")),
  };
}

interface WindowQuery extends RequestOptions {
  capability: CloudflareCapability;
  host: string;
  from: number;
  until: number;
  preparePath: (path: string) => string | null;
}

async function getGroups(input: WindowQuery, from: number, until: number) {
  const { capability, host } = input;
  const candidates: string[] = AI_CLIENT_USER_AGENTS.map(
    (ua) => "{userAgent_like:" + JSON.stringify("%" + ua + "%") + "}",
  );
  if (capability.detectionIds)
    candidates.push(
      "{botDetectionIds_hasany:[" +
        Array.from(detectionClients.keys()).join(",") +
        "]}",
    );
  const filter =
    '{requestSource:"eyeball",clientRequestHTTPHost:' +
    JSON.stringify(host) +
    ",datetime_geq:" +
    JSON.stringify(new Date(from).toISOString()) +
    ",datetime_lt:" +
    JSON.stringify(new Date(until).toISOString()) +
    ",OR:[" +
    candidates.join(",") +
    "]}";
  const dimensions = [
    ...required,
    ...(capability.detectionIds ? ["botDetectionIds"] : []),
  ].join(" ");
  const requested =
    "httpRequestsAdaptiveGroups(filter:" +
    filter +
    ",limit:" +
    capability.maxGroups +
    "){count dimensions{" +
    dimensions +
    "}" +
    (capability.bytes ? " sum {edgeResponseBytes}" : "") +
    (capability.sampleInterval ? " avg {sampleInterval}" : "") +
    "}";
  const zone = await graphQL(input, requested);
  if (!Array.isArray(zone.httpRequestsAdaptiveGroups))
    throw new CloudflareSyncError("incompatible");
  return zone.httpRequestsAdaptiveGroups as unknown[];
}

function dimensionsFor(
  row: Record<string, unknown>,
  input: WindowQuery,
): GroupedAiRequest | null {
  const dimensions = object(row.dimensions);
  const count = metric(row.count);
  const status = metric(dimensions?.edgeResponseStatus);
  if (
    !dimensions ||
    count === null ||
    status === null ||
    status > 599 ||
    (status > 0 && status < 100) ||
    typeof dimensions.clientRequestHTTPHost !== "string" ||
    typeof dimensions.clientRequestPath !== "string" ||
    typeof dimensions.datetimeHour !== "string" ||
    hostname(dimensions.clientRequestHTTPHost) !== input.host ||
    Date.parse(dimensions.datetimeHour) !==
      Math.floor(input.from / HOUR_MS) * HOUR_MS
  )
    throw new CloudflareSyncError("incompatible");
  if (!count) return null;
  const declared =
    typeof dimensions.userAgent === "string"
      ? classifyAiClient(dimensions.userAgent)?.id
      : undefined;
  const matches = new Set<number>();
  if (
    input.capability.detectionIds &&
    Array.isArray(dimensions.botDetectionIds)
  ) {
    for (const id of dimensions.botDetectionIds as unknown[]) {
      const client =
        typeof id === "number" ? detectionClients.get(id) : undefined;
      if (client !== undefined) matches.add(client);
    }
  }
  const verified =
    matches.size === 1
      ? matches.values().next().value
      : declared && matches.has(declared)
        ? declared
        : undefined;
  const clientId = verified ?? declared;
  if (!clientId) return null;
  const requestPath = input.preparePath(dimensions.clientRequestPath);
  if (requestPath === null) return null;
  const bytes = input.capability.bytes
    ? metric(object(row.sum)?.edgeResponseBytes)
    : null;
  return {
    dimensions: {
      hostname: input.host,
      clientId,
      verification: verified
        ? AI_REQUEST_VERIFICATION.cloudflare
        : AI_REQUEST_VERIFICATION.declared,
      status,
      method: 0,
      contentType: 0,
      cacheStatus: 0,
    },
    path: requestPath,
    totals: [count, bytes ?? 0, bytes === null ? 0 : count, 0, 0],
  };
}

export async function fetchCloudflareHour(input: WindowQuery): Promise<{
  rows: GroupedAiRequest[];
  sampling: "sampled" | "unknown";
  queries: number;
}> {
  if (
    !hostname(input.host) ||
    input.host !== hostname(input.host) ||
    input.from >= input.until ||
    Math.floor(input.from / HOUR_MS) !== Math.floor((input.until - 1) / HOUR_MS)
  )
    throw new CloudflareSyncError("incompatible");

  const queue: Array<[number, number]> = [[input.from, input.until]];
  let queries = 0;
  let sampled = false;
  const rows: GroupedAiRequest[] = [];
  function split(from: number, until: number) {
    if (
      until - from <= minimumWindow ||
      queue.length + queries >= maxQueriesPerHour
    )
      throw new CloudflareSyncError("truncated");
    const middle = Math.floor((from + until) / 2 / 1000) * 1000;
    queue.push([from, middle], [middle, until]);
  }
  while (queue.length) {
    const [from, until] = queue.shift()!;
    if (until - from > input.capability.maxWindowSeconds * 1_000) {
      split(from, until);
      continue;
    }
    if (++queries > maxQueriesPerHour)
      throw new CloudflareSyncError("truncated");
    let groups: unknown[];
    try {
      groups = await getGroups(input, from, until);
    } catch (error) {
      if (!(error instanceof CloudflareSyncError) || error.code !== "truncated")
        throw error;
      split(from, until);
      continue;
    }
    if (groups.length >= input.capability.maxGroups) {
      split(from, until);
      continue;
    }
    for (const value of groups) {
      const group = object(value);
      if (!group) throw new CloudflareSyncError("incompatible");
      const interval = object(group.avg)?.sampleInterval;
      if (typeof interval === "number" && interval > 1) sampled = true;
      const row = dimensionsFor(group, input);
      if (row) rows.push(row);
    }
    if (rows.length > 12_000) throw new CloudflareSyncError("truncated");
  }
  return { rows, sampling: sampled ? "sampled" : "unknown", queries };
}

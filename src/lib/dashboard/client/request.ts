import type {
  FetchPrivateJsonOptions,
  PrivateReadTransport,
  PrivateRequestParams,
} from "@/lib/dashboard/client/data/types";
import { toQueryString } from "@/lib/dashboard/client/utils";
import type { ManagementJsonValue } from "@/lib/dashboard/management-data";
import {
  analyticsFilterRegistry,
  filterDocumentHasSimpleEventFacts,
  parseFilterParams,
} from "@/lib/filter-contract";
import { createTaskSlots } from "@/lib/task-slots";
// Concurrent identical GET requests share a single in-flight promise so a
// dashboard page mounting many cards at once does not fan out into multiple
// fetches for the same URL. The map is cleared as soon as the request
// settles so subsequent retries / re-fetches still hit the network.
const inflightPrivateRequests = new Map<string, Promise<unknown>>();
const PUBLIC_SITE_ID_PREFIX = "public:";
function throwAbortError(): never {
  const error = new Error("Aborted");
  error.name = "AbortError";
  throw error;
}
function publicSlugFromParams(params?: PrivateRequestParams): string | null {
  const siteId = params?.siteId;
  if (typeof siteId !== "string") return null;
  if (!siteId.startsWith(PUBLIC_SITE_ID_PREFIX)) return null;
  const slug = siteId.slice(PUBLIC_SITE_ID_PREFIX.length).trim();
  return slug.length > 0 ? slug : null;
}
function publicPathForPrivateRequest(path: string, slug: string): string {
  const endpoint = path.replace(/^\/api\/private\/?/, "");
  return `/api/public/share/${encodeURIComponent(slug)}/${endpoint}`;
}
function paramsWithoutSiteId(
  params?: PrivateRequestParams,
): PrivateRequestParams | undefined {
  if (!params) return undefined;
  const next = { ...params };
  delete next.siteId;
  return next;
}
export function publicDashboardSiteId(slug: string): string {
  return `${PUBLIC_SITE_ID_PREFIX}${slug}`;
}
type QueuedPrivateRead = {
  path: string;
  query: string;
  signal?: AbortSignal;
  single: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};
type PrivateReadGroup = {
  /** Waits for a place of an expensive read. */
  scan: boolean;
  size: number;
  /** What to read alone after the merged read failed. */
  unmergeable?: (item: QueuedPrivateRead) => string;
  items: QueuedPrivateRead[];
  timer?: ReturnType<typeof setTimeout>;
};
const privateReadGroups = new Map<string, PrivateReadGroup>();
const PRIVATE_BATCH_SIZE = 4;
// Without filters, one statement serves all cards and the map of the overview.
const UNFILTERED_OVERVIEW_BATCH_SIZE = 5;
// The technology, sources, UTM and attribution pages: all reports of one page
// read the same visits or conversions, so one statement serves them.
const REPORT_BATCH_SIZE = 7;
const REPORT_BATCHES = [
  /^(?:browser-(?:trend|engine-trend|radar|version-breakdown|cross-breakdown)|client-(?:dimension-trend|cross-breakdown))$/,
  /^attribution-(?:report|paths)$/,
  /^utm-(?:dimension-trend|source|medium|campaign|term|content)$/,
  // The overview reads the same source tables together with its other cards.
  /^(?:referrer-(?:channel-dimension-trend|radar|summary)|overview-source-(?:domain|channel))$/,
];
/** Parameters in which the reports of such a batch may differ. */
const REPORT_PARAMS = [
  "interval",
  "dimension",
  "credited",
  "limit",
  "topN",
  "browserLimit",
  "versionLimit",
  "minorVersions",
  "osLimit",
  "deviceTypeLimit",
  "primaryDimension",
  "secondaryDimension",
  "primaryLimit",
  "secondaryLimit",
];
function batchableOverviewPath(path: string): boolean {
  return /^(?:page-query|overview-page-(?:path|title|hostname)|overview-source-channel|overview-client-(?:browser|os-version|device-type|language|screen-size)|overview-geo-(?:country|region|city|continent|timezone|organization))$/.test(
    path,
  );
}
function isUnfilteredOverviewPath(path: string): boolean {
  return (
    batchableOverviewPath(path) ||
    path === "overview-source-domain" ||
    path === "overview-geo-points"
  );
}
function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}
/** One goal or funnel analysis, not the list of definitions. */
function isConversionRead(path: string, params?: PrivateRequestParams) {
  return (
    /\/(?:funnels|goal-summary|goal-timeseries)$/.test(path) &&
    Boolean(params?.id)
  );
}
/** The expensive reads: several raw scans, or one that a filter slows down. */
function isScanRead(path: string, params?: PrivateRequestParams): boolean {
  return (
    isConversionRead(path, params) ||
    /\/(?:performance|retention|visitors|sessions|pages-dashboard|events-summary|events-records|attribution-report|attribution-paths|traffic-patterns|[a-z-]+-(?:trend|radar|breakdown))$/.test(
      path,
    ) ||
    Object.keys(params ?? {}).some((key) => key.startsWith("filter["))
  );
}
// D1 serves a database one query at a time, and rejects everything that waits
// once the queue takes too long. Reads beyond these limits wait in the page,
// where cancelling still drops them. Cheaper reports have their own places, so
// they never wait for an expensive one.
const withScanSlot = createTaskSlots(2);
const withReportSlot = createTaskSlots(4);
function readSlot(path: string, params?: PrivateRequestParams) {
  if (typeof window === "undefined") return null;
  if (isScanRead(path, params)) return withScanSlot;
  return params?.from === undefined ? null : withReportSlot;
}
// One merged statement can exceed a limit of D1 that each read alone stays
// under. After a failure, the next attempt of a definition is made alone.
const unmergeableReads = new Set<string>();
function conversionIdentity(path: string, query: string): string {
  const params = new URLSearchParams(query);
  return [path, params.get("siteId"), params.get("id")].join(":");
}
// The batch endpoint is missing, or it does not accept these reads, as during
// a rolling deployment. Both are decided before anything is read.
const BATCH_REJECTED_STATUSES = new Set([400, 404, 405, 413, 415]);

/** Returns the reads that the batch did not run and that may be sent alone. */
async function sendPrivateBatch(
  queued: readonly QueuedPrivateRead[],
  siteId: string,
  onFailure: (item: QueuedPrivateRead) => void,
): Promise<readonly QueuedPrivateRead[]> {
  const items = queued.filter((item) => {
    if (!item.signal?.aborted) return true;
    item.reject(abortError());
    return false;
  });
  if (items.length < 2) return items;
  const controller = new AbortController();
  const onAbort = () => {
    for (const item of items) {
      if (item.signal?.aborted) item.reject(abortError());
    }
    if (items.every((item) => item.signal?.aborted)) controller.abort();
  };
  for (const item of items)
    item.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetch(
      "/api/private/query-batch" + toQueryString({ siteId }),
      {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          items: items.map(({ path, query }) => ({ path, query })),
        }),
        signal: controller.signal,
      },
    );
    if (BATCH_REJECTED_STATUSES.has(response.status))
      return items.filter((item) => {
        if (!item.signal?.aborted) return true;
        item.reject(abortError());
        return false;
      });
    if (!response.ok)
      throw new Error(
        "Request failed (" + response.status + " /api/private/query-batch)",
      );
    const payload = (await response.json()) as {
      ok?: boolean;
      items?: { status?: number; body?: unknown }[];
    };
    if (
      payload.ok !== true ||
      !Array.isArray(payload.items) ||
      payload.items.length !== items.length ||
      payload.items.some(
        (item) =>
          !item ||
          typeof item !== "object" ||
          !Number.isInteger(item.status) ||
          !("body" in item),
      )
    ) {
      throw new Error("Invalid batch response");
    }
    items.forEach((item, i) => {
      const result = payload.items![i]!;
      if (item.signal?.aborted) item.reject(abortError());
      else if (result.status! >= 200 && result.status! < 300)
        item.resolve(result.body);
      else {
        onFailure(item);
        item.reject(
          new Error(
            "Request failed (" +
              result.status +
              " /api/private/" +
              item.path +
              ")",
          ),
        );
      }
    });
  } catch (error) {
    // The server may already have run these reads. Sending them one by one
    // would run each of them again, so the callers decide about a retry.
    for (const item of items) {
      if (item.signal?.aborted) item.reject(abortError());
      else {
        onFailure(item);
        item.reject(error);
      }
    }
  } finally {
    for (const item of items)
      item.signal?.removeEventListener("abort", onAbort);
  }
  return [];
}
async function flushPrivateReads(
  key: string,
  group: PrivateReadGroup,
  siteId: string,
) {
  if (privateReadGroups.get(key) !== group) return;
  privateReadGroups.delete(key);
  clearTimeout(group.timer);
  const send = () =>
    sendPrivateBatch(group.items, siteId, (item) => {
      if (group.unmergeable) unmergeableReads.add(group.unmergeable(item));
    });
  const alone = await (group.scan ? withScanSlot : withReportSlot)(send);
  for (const item of alone) item.single().then(item.resolve, item.reject);
}
function queuePrivateRead<T>(
  path: string,
  params: PrivateRequestParams | undefined,
  options: FetchPrivateJsonOptions | undefined,
  single: () => Promise<T>,
): Promise<T> | undefined {
  const endpoint = path.replace(/^\/api\/private\//, "");
  const siteId = params?.siteId;
  const conversion =
    endpoint !== "goal-timeseries" && isConversionRead(path, params);
  const report = options?.batchOverview
    ? -1
    : REPORT_BATCHES.findIndex((batch) => batch.test(endpoint));
  const filtered = Object.keys(params ?? {}).some((key) =>
    key.startsWith("filter["),
  );
  const maxLimit = endpoint === "overview-geo-points" ? 5000 : 100;
  if (
    typeof window === "undefined" ||
    (!conversion && report < 0 && !options?.batchOverview) ||
    typeof siteId !== "string" ||
    siteId.startsWith(PUBLIC_SITE_ID_PREFIX) ||
    import.meta.env.VITE_DEMO_MODE === "1" ||
    !params ||
    (report < 0 &&
      (conversion
        ? filtered
        : !(filtered
            ? batchableOverviewPath(endpoint)
            : isUnfilteredOverviewPath(endpoint)) ||
          !Number.isInteger(Number(params.limit)) ||
          Number(params.limit) < 1 ||
          Number(params.limit) > maxLimit)) ||
    params.compare != null ||
    params.cursor ||
    params.search ||
    params.from == null ||
    params.to == null
  )
    return undefined;
  const query = toQueryString(params);
  if (query.length > 8192) return undefined;
  if (conversion && unmergeableReads.has(conversionIdentity(endpoint, query)))
    return undefined;
  if (
    filtered &&
    report < 0 &&
    params.scope !== "session" &&
    params.scope !== "visitor"
  ) {
    if (
      params.scope != null &&
      params.scope !== "event" &&
      params.scope !== "auto"
    )
      return undefined;
    try {
      if (
        !filterDocumentHasSimpleEventFacts(
          parseFilterParams(
            new URLSearchParams(query),
            analyticsFilterRegistry,
          ),
        )
      )
        return undefined;
    } catch {
      // The original GET adapter owns validation; do not turn malformed input
      // into a different client-side error.
      return undefined;
    }
  }
  const shared = new URLSearchParams(query);
  for (const name of ["limit", "sort", "direction"]) shared.delete(name);
  shared.sort();
  if (conversion) {
    shared.delete("id");
    shared.delete("goalFingerprint");
  }
  if (report >= 0) for (const name of REPORT_PARAMS) shared.delete(name);
  const key = conversion
    ? endpoint + ":" + shared.toString()
    : report >= 0
      ? report + ":" + shared.toString()
      : shared.toString();
  if (unmergeableReads.has(key)) return undefined;
  return new Promise<T>((resolve, reject) => {
    let group = privateReadGroups.get(key);
    if (!group) {
      group = {
        scan: conversion || filtered || report >= 0,
        size:
          report >= 0
            ? REPORT_BATCH_SIZE
            : conversion || filtered
              ? PRIVATE_BATCH_SIZE
              : UNFILTERED_OVERVIEW_BATCH_SIZE,
        unmergeable: conversion
          ? (item) => conversionIdentity(item.path, item.query)
          : report >= 0
            ? () => key
            : undefined,
        items: [],
      };
      privateReadGroups.set(key, group);
      const current = group;
      current.timer = setTimeout(() => {
        void flushPrivateReads(key, current, siteId);
      }, 5);
    }
    group.items.push({
      path: endpoint,
      query,
      signal: options?.signal,
      single,
      resolve: (value) => resolve(value as T),
      reject,
    });
    if (group.items.length === group.size)
      void flushPrivateReads(key, group, siteId);
  });
}

/** The exact URL identity is shared by the SSR planner and existing query functions.
 * No filter, sort, comparison, cursor or time field is omitted. */
export function privateReadIdentity(
  path: string,
  params?: PrivateRequestParams,
): string {
  const query = new URLSearchParams(toQueryString(params));
  query.sort();
  return path + "?" + query.toString();
}
export type DeferredPrivateReadResult =
  { value: ManagementJsonValue } | { json: string };
export type DeferredPrivateReads = Record<
  string,
  Promise<DeferredPrivateReadResult | null>
>;
const consumedPrivateReads = new WeakSet<object>();
// Match the normalized React Query freshness window. Pending reads can
// still finish independently; an unused resolved read cannot become a
// second long-lived cache held by the route loader.
const DEFERRED_READ_FRESH_MS = 15_000;
const deferredReadExpiry = new WeakMap<object, number>();
function trackDeferredReadExpiry(reads: DeferredPrivateReads): void {
  for (const deferred of Object.values(reads)) {
    if (deferredReadExpiry.has(deferred)) continue;
    deferredReadExpiry.set(deferred, Infinity);
    const settle = () => {
      deferredReadExpiry.set(deferred, Date.now() + DEFERRED_READ_FRESH_MS);
    };
    void deferred.then(settle, settle);
  }
}

/** Reuse the streamed response inside the normal React Query queryFn. The
 * query cache retains its existing normalized result/key, not a second cache.
 * A cancelled observer cannot install data from a stale navigation. */
export function createDeferredPrivateReadTransport(
  reads: DeferredPrivateReads,
): PrivateReadTransport {
  trackDeferredReadExpiry(reads);
  return async <T>(
    path: string,
    params?: PrivateRequestParams,
    options?: FetchPrivateJsonOptions,
  ): Promise<T> => {
    const signal = options?.signal;
    if (signal?.aborted) throwAbortError();
    const deferred = reads[privateReadIdentity(path, params)];
    if (
      deferred !== undefined &&
      !consumedPrivateReads.has(deferred) &&
      Date.now() < (deferredReadExpiry.get(deferred) ?? 0)
    ) {
      let abort: (() => void) | undefined;
      try {
        const result = await (signal
          ? Promise.race([
              deferred.catch(() => null),
              new Promise<never>((_, reject) => {
                abort = () => reject(abortError());
                signal.addEventListener("abort", abort, { once: true });
              }),
            ])
          : deferred.catch(() => null));
        if (signal?.aborted) throwAbortError();
        consumedPrivateReads.add(deferred);
        if (result) {
          if ("value" in result) return result.value as T;
          try {
            const value: unknown = JSON.parse(result.json);
            if (value && typeof value === "object" && !Array.isArray(value))
              return value as T;
          } catch {
            // A malformed streamed body must take the same network fallback
            // as a failed server read, rather than becoming an empty chart.
          }
        }
      } finally {
        if (abort) signal?.removeEventListener("abort", abort);
      }
    }
    const fallback = options?.deferredFallback ?? fetchPrivateJson;
    return fallback<T>(path, params, {
      ...options,
      transport: undefined,
      deferredFallback: undefined,
    });
  };
}

export async function fetchPrivateJson<T>(
  path: string,
  params?: PrivateRequestParams,
  options?: FetchPrivateJsonOptions,
): Promise<T> {
  if (options?.signal?.aborted) {
    throwAbortError();
  }
  if (options?.transport) return options.transport<T>(path, params, options);
  const publicSlug = publicSlugFromParams(params);
  const requestPath = publicSlug
    ? publicPathForPrivateRequest(path, publicSlug)
    : path;
  const requestParams = publicSlug ? paramsWithoutSiteId(params) : params;
  const url = `${requestPath}${toQueryString(requestParams)}`;
  const shouldDedupe = options?.dedupe !== false && !options?.signal;
  const existing = shouldDedupe
    ? (inflightPrivateRequests.get(url) as Promise<T> | undefined)
    : undefined;
  if (existing) return existing;
  const send = async () => {
    if (
      import.meta.env.VITE_DEMO_MODE === "1" &&
      typeof window !== "undefined"
    ) {
      const { isDemoLocalRead, demoPublicQueryRoute } =
        await import("@/lib/demo/transport/protocol");
      if (
        isDemoLocalRead(requestPath, params?.siteId) ||
        (publicSlug && demoPublicQueryRoute(requestPath))
      ) {
        const { fetchDemoBrowserJson } =
          await import("@/lib/demo/transport/client");
        return fetchDemoBrowserJson<T>(url, options?.signal);
      }
    }
    const res = await fetch(url, {
      method: "GET",
      credentials: publicSlug ? "omit" : "include",
      cache: options?.cache,
      signal: options?.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Request failed (${res.status} ${requestPath}): ${text}`);
    }
    return (await res.json()) as T;
  };
  const withSlot = readSlot(path, params);
  const single = withSlot
    ? () =>
        withSlot(async () => {
          if (options?.signal?.aborted) throwAbortError();
          return send();
        })
    : send;
  const promise = queuePrivateRead(path, params, options, single) ?? single();
  if (shouldDedupe) {
    inflightPrivateRequests.set(url, promise);
    void promise
      .finally(() => {
        if (inflightPrivateRequests.get(url) === promise) {
          inflightPrivateRequests.delete(url);
        }
      })
      .catch(() => {});
  }
  return promise;
}
export async function fetchPrivateJsonMutate<T>(
  path: string,
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  params?: PrivateRequestParams,
  body?: unknown,
): Promise<T> {
  const url = `${path}${toQueryString(params)}`;
  if (
    import.meta.env.VITE_DEMO_MODE === "1" &&
    typeof window !== "undefined" &&
    typeof params?.siteId === "string" &&
    params.siteId.startsWith("demo-site-")
  ) {
    const { isDemoLocalMutationPath } =
      await import("@/lib/demo/transport/protocol");
    if (isDemoLocalMutationPath(path, method)) {
      const { fetchDemoBrowserJson } =
        await import("@/lib/demo/transport/client");
      return fetchDemoBrowserJson<T>(url, undefined, { method, body });
    }
  }
  const res = await fetch(url, {
    method,
    credentials: "include",
    cache: "no-store",
    ...(body != null
      ? {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Request failed (${res.status} ${path}): ${text}`);
  }
  return (await res.json()) as T;
}

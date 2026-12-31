import { queryOptions } from "@tanstack/react-query";
import type { z } from "zod";

import { readCanvasCardBatchUrl } from "@/lib/custom-dashboards/client/api";
import {
  type CanvasCardBatchItem,
  type CanvasCardSelection,
  canvasSavedCardBatchRequest,
} from "@/lib/custom-dashboards/contract/canvas-http";
import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type {
  createCustomAnalysisSchema,
  CustomAnalysisDetail,
  CustomAnalysisList,
  updateCustomAnalysisSchema,
} from "@/lib/custom-dashboards/contract/custom-analysis";
import type {
  GuidedContext,
  GuidedField,
} from "@/lib/custom-dashboards/presets/guided";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import type { readAnalysisGenerationCatalog } from "@/lib/custom-dashboards/server/custom-analysis-principal";
import type { OfficialAnalysisStatus } from "@/lib/custom-dashboards/server/official-analysis-status";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { Locale } from "@/lib/i18n/config";

const BASE = "/api/private/custom-analyses";

export function analysisHref(
  to: string,
  search: URLSearchParams,
  edit = false,
) {
  const selection = new URLSearchParams(search);
  for (const key of ["edit", "official", "event", "detail", "eventName"])
    selection.delete(key);
  if (edit) selection.set("edit", "1");
  const suffix = serializeDashboardSearchParams(selection);
  return suffix ? to + "?" + suffix : to;
}

export class CustomAnalysisRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

function path(siteId: string, route = "") {
  return BASE + route + "?siteId=" + encodeURIComponent(siteId);
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  if (import.meta.env.VITE_DEMO_MODE === "1" && typeof window !== "undefined") {
    const { handleDemoAnalysisResource } =
      await import("@/lib/custom-dashboards/demo/custom-analyses");
    init?.signal?.throwIfAborted();
    const result = await handleDemoAnalysisResource(
      new URL(url, window.location.origin),
      init?.method ?? "GET",
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      new Headers(init?.headers).get("if-match"),
    );
    if (!result.body.ok)
      throw new CustomAnalysisRequestError(result.status, result.body.code);
    return result.body as T;
  }
  const response = await fetch(url, {
    cache: "no-store",
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      code?: string;
    } | null;
    throw new CustomAnalysisRequestError(
      response.status,
      body?.code ?? "request_failed",
    );
  }
  return (await response.json()) as T;
}

async function mutation<T>(
  url: string,
  method: string,
  input?: unknown,
  version?: string,
): Promise<T> {
  const result = await request<{ data: T }>(url, {
    method,
    ...(version ? { headers: { "if-match": '"' + version + '"' } } : {}),
    ...(input ? { body: JSON.stringify(input) } : {}),
  });
  return result.data;
}

export const customAnalysisKeys = {
  lists: (viewer: string, siteId: string) =>
    ["project-analyses", viewer, siteId] as const,
  detail: (viewer: string, siteId: string, id: string) =>
    ["project-analysis", viewer, siteId, id] as const,
};

export function customAnalysisListQueryOptions(
  viewer: string,
  siteId: string,
  search: string,
  cursor?: string,
  sort: "recent" | "name" = "recent",
) {
  const url =
    path(siteId) +
    "&" +
    new URLSearchParams({ search, sort, ...(cursor ? { cursor } : {}) });
  return queryOptions({
    queryKey: [
      ...customAnalysisKeys.lists(viewer, siteId),
      search,
      cursor,
      sort,
    ],
    queryFn: async ({ signal }) =>
      (await request<{ data: CustomAnalysisList }>(url, { signal })).data,
    staleTime: 15_000,
  });
}

export function customAnalysisDetailQueryOptions(
  viewer: string,
  siteId: string,
  id: string,
) {
  return queryOptions({
    queryKey: customAnalysisKeys.detail(viewer, siteId, id),
    queryFn: async ({ signal }) =>
      (
        await request<{ data: CustomAnalysisDetail }>(
          path(siteId, "/" + encodeURIComponent(id)),
          { signal },
        )
      ).data,
    staleTime: 15_000,
  });
}

export function officialAnalysisStatusQueryOptions(
  viewer: string,
  siteId: string,
  id: string,
) {
  return queryOptions({
    queryKey: ["official-analysis-status", viewer, siteId, id],
    queryFn: async ({ signal }): Promise<OfficialAnalysisStatus> =>
      import.meta.env.VITE_DEMO_MODE === "1"
        ? { collection: "on", history: "present" }
        : (
            await request<{ data: OfficialAnalysisStatus }>(
              path(siteId, "/official/" + encodeURIComponent(id)),
              { signal },
            )
          ).data,
    staleTime: 30_000,
  });
}

export function createCustomAnalysis(
  siteId: string,
  input: z.input<typeof createCustomAnalysisSchema>,
) {
  return mutation<CustomAnalysisDetail>(path(siteId), "POST", input);
}

export function updateCustomAnalysis(
  siteId: string,
  id: string,
  version: string,
  input: z.input<typeof updateCustomAnalysisSchema>,
) {
  return mutation<CustomAnalysisDetail>(
    path(siteId, "/" + encodeURIComponent(id)),
    "PATCH",
    input,
    version,
  );
}

export function copyCustomAnalysis(
  siteId: string,
  id: string,
  version: string,
  name: string,
) {
  return mutation<CustomAnalysisDetail>(
    path(siteId, "/" + encodeURIComponent(id) + "/copy"),
    "POST",
    { name },
    version,
  );
}

export function archiveCustomAnalysis(
  siteId: string,
  id: string,
  version: string,
) {
  return mutation<{ id: string }>(
    path(siteId, "/" + encodeURIComponent(id)),
    "DELETE",
    undefined,
    version,
  );
}

export async function readCustomAnalysisCatalog(
  siteId: string,
  eventKeys: readonly string[],
  window: TimeWindow,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof readAnalysisGenerationCatalog>>> {
  if (import.meta.env.VITE_DEMO_MODE === "1") {
    const [{ fetchEventTypeFields }, { ANALYSIS_PRESET_LIMITS }] =
      await Promise.all([
        import("@/lib/dashboard/client/data/events"),
        import("@/lib/custom-dashboards/presets/analyses"),
      ]);
    return Promise.all(
      eventKeys.map(async (eventKey) => {
        const { data } = await fetchEventTypeFields(
          siteId,
          window,
          undefined,
          undefined,
          {
            eventKey,
            signal,
            limit: ANALYSIS_PRESET_LIMITS.fieldsPerEvent,
          },
        );
        const fields = data.items.map(({ path, valueType, events }) => ({
          path,
          valueType,
          events,
        }));
        return {
          entry: {
            eventKey,
            status: fields.length ? "available" : "empty",
            fields: fields.length,
            truncated: data.pagination.hasMore,
          },
          fields,
        };
      }),
    );
  }
  const { data } = await request<{
    data: Awaited<ReturnType<typeof readAnalysisGenerationCatalog>>;
  }>(path(siteId, "/catalog"), {
    method: "POST",
    signal,
    body: JSON.stringify({
      kind: "events",
      eventKeys,
      timeRange: {
        kind: "absolute",
        from: new Date(window.from).toISOString(),
        to: new Date(window.to).toISOString(),
        timeZone: window.timeZone,
      },
    }),
  });
  return data;
}

/** The fields whose values are read at first, and with every further step. */
export const GUIDED_FIELDS = 40;
/** The most fields one catalog read lists. */
const CATALOG_FIELDS = 200;

export interface GuidedFields {
  readonly fields: GuidedField[];
  readonly context: GuidedContext;
  /** Fields of the event that are not among them yet. */
  readonly more: number;
  /** Whether there are more than the catalog lists, so `more` is a minimum. */
  readonly open: boolean;
}

/**
 * One event's fields with their most frequent values, and what its records
 * carry besides them. A failed read fails the whole, never reads as empty.
 * Fields already read are taken from `known`.
 */
export async function readGuidedFields(
  siteId: string,
  eventKey: string,
  window: TimeWindow,
  signal: AbortSignal,
  limit = GUIDED_FIELDS,
  known: readonly GuidedField[] = [],
): Promise<GuidedFields> {
  const [events, guided] = await Promise.all([
    import("@/lib/dashboard/client/data/events"),
    import("@/lib/custom-dashboards/presets/guided"),
  ]);
  const { sensitiveField, answerable } = guided;
  const { data } = await events.fetchEventTypeFields(
    siteId,
    window,
    undefined,
    undefined,
    { eventKey, signal, limit: CATALOG_FIELDS, strict: true },
  );
  const byPath = new Map<string, GuidedField>();
  for (const { path, valueType, events: count } of data.items) {
    if (valueType === "null") continue;
    const seen = byPath.get(path);
    byPath.set(path, {
      path,
      valueType,
      events: Math.max(count, seen?.events ?? 0),
      values: [],
      moreValues: false,
      mixed: seen && (seen.mixed || seen.valueType !== valueType),
    });
  }
  const parsed = parseEventKey(eventKey);
  const listed = [...byPath.values()];
  const fields = await Promise.all(
    listed.slice(0, limit).map(async (field) => {
      const read = known.find(
        ({ path, valueType, mixed = false }) =>
          path === field.path &&
          valueType === field.valueType &&
          mixed === Boolean(field.mixed),
      );
      if (read) return read;
      if (!answerable(field) || sensitiveField(eventKey, field.path))
        return field;
      const values = await events.fetchEventTypeFieldValues(
        siteId,
        window,
        parsed?.system ? eventKey : parsed?.name,
        field.path,
        field.valueType,
        undefined,
        { limit: 20, signal, strict: true },
      );
      return {
        ...field,
        values: values.data.items,
        moreValues: values.data.pagination.hasMore,
      };
    }),
  );
  const pairs = guided.pairCandidates(eventKey, fields);
  const probes = guided.guidedProbes(siteId, eventKey, pairs);
  if (!probes.ok) throw new CustomAnalysisRequestError(400, "invalid_request");
  const selection: CanvasCardSelection = {
    timeRange: {
      kind: "absolute",
      from: new Date(window.from).toISOString(),
      to: new Date(window.to).toISOString(),
      timeZone: window.timeZone,
    },
    interval: "day",
    comparison: "off",
  };
  const [sources, pages, ...paired] = await Promise.all(
    probes.config.cards.map(async (card) => {
      const read = await readCustomAnalysisDraft(
        siteId,
        card.id,
        selection,
        probes.config,
        signal,
      );
      const query = read.queries[0];
      if (read.status !== "ok" || !query || query.status === "error")
        throw new CustomAnalysisRequestError(502, "request_failed");
      return query.current.rows.map(({ values }) =>
        Object.fromEntries(
          Object.entries(values).map(([id, cell]) => [
            id,
            cell.kind === "value" && cell.value !== ""
              ? String(cell.value)
              : null,
          ]),
        ),
      );
    }),
  );
  const context: GuidedContext = {
    visitors: guided.coverage(sources!, "visitors"),
    sessions: guided.coverage(sources!, "sessions"),
    pages: !pages!.length || pages!.some((row) => row.page !== null),
    twins: pairs.flatMap(([first, second], index) =>
      guided.oneToOne(paired[index]!) ? [[first.path, second.path]] : [],
    ),
  };
  return {
    fields,
    context,
    more: listed.length - fields.length,
    open: data.pagination.hasMore,
  };
}

export async function readCustomAnalysisDraft(
  siteId: string,
  cardId: string,
  selection: CanvasCardSelection,
  config: DashboardConfigV2,
  signal: AbortSignal,
): Promise<CanvasCardRead> {
  if (import.meta.env.VITE_DEMO_MODE === "1" && typeof window !== "undefined") {
    const { readDemoAnalysisCards } =
      await import("@/lib/custom-dashboards/demo/custom-analyses");
    const item = (
      await readDemoAnalysisCards(siteId, [cardId], selection, config, signal)
    ).cards[0];
    if (!item || !("data" in item))
      throw new CustomAnalysisRequestError(
        item?.error.status ?? 502,
        item?.error.code ?? "request_failed",
      );
    return item.data;
  }
  const result = await request<{ data: CanvasCardRead }>(
    path(siteId, "/preview") + "&cardId=" + encodeURIComponent(cardId),
    { method: "POST", body: JSON.stringify({ ...selection, config }), signal },
  );
  return result.data;
}

export async function readCustomAnalysisCardBatch(
  siteId: string,
  id: string,
  cardIds: readonly [string, ...string[]],
  selection: CanvasCardSelection,
  signal: AbortSignal,
  onItem?: (item: CanvasCardBatchItem<CanvasCardRead>) => void,
  official?: { locale: Locale; config: DashboardConfigV2 },
) {
  if (import.meta.env.VITE_DEMO_MODE === "1" && typeof window !== "undefined") {
    const { demoAnalysisConfig, readDemoAnalysisCards } =
      await import("@/lib/custom-dashboards/demo/custom-analyses");
    const config = official?.config ?? demoAnalysisConfig(siteId, id);
    if (!config) throw new CustomAnalysisRequestError(404, "not_found");
    const { cards } = await readDemoAnalysisCards(
      siteId,
      cardIds,
      selection,
      config,
      signal,
    );
    return cards;
  }
  const href = canvasSavedCardBatchRequest(id, cardIds, selection);
  const suffix = href.slice(href.indexOf("?") + 1);
  return readCanvasCardBatchUrl(
    path(siteId, (official ? "/official/" : "/") + encodeURIComponent(id)) +
      "&" +
      suffix +
      (official ? "&locale=" + official.locale : ""),
    signal,
    onItem,
  );
}

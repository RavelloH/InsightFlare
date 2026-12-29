import { AsyncLocalStorage } from "node:async_hooks";

import { assertD1StatementBudget } from "@/lib/db";
import {
  analyticsFilterRegistry,
  effectiveScopeForPagination,
  filterFingerprint,
  type QueryAudience,
} from "@/lib/edge/analytics/contract";
import {
  currentHotspotCollector,
  type DimensionBatchOutcome,
  type HotspotCollector,
} from "@/lib/edge/analytics-engine/hotspot-collector";
import { runWithQueryIdentity } from "@/lib/edge/analytics-engine/query-registry";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import { isD1Overload } from "@/lib/edge/runtime/d1-overload";
import type { Env } from "@/lib/edge/types";

import {
  inVisitReportBatch,
  readVisitReport,
  visitTableReport,
} from "./technology/visit-reports";
import type {
  ClientDimensionTabs,
  DimensionRow,
  FilterDocument,
  GeoDimensionTabs,
  GeoTabRow,
  QueryWindow,
  ReferrerRow,
} from "./core";
import {
  buildVisitFilterSql,
  buildVisitSourceCte,
  cityValueExpr,
  geoTabLabel,
  queryD1All,
  regionValueExpr,
  visitSourceBindings,
} from "./core";
import {
  sessionEntryRollupSql,
  usesSessionEntryAttribution,
} from "./core-dimensions";
import type { D1ReadDiagnostics } from "./diagnostics";
import {
  decodePageCursor,
  encodePageCursor,
  hasExactKeys,
  type PageResult,
  pageResult,
  paginationBindingForWindow,
} from "./pagination";
import type { ScopedDatasetSql } from "./scoped-dataset";
import {
  scopedDatasetFor,
  scopedDatasetForUnpreparedReader,
} from "./scoped-dataset";
import {
  buildSessionEdgePagesSql,
  type SessionEdge,
  type SessionEdgePage,
  type SessionEdgeSource,
} from "./session-edges";
import {
  buildVisitCardsSql,
  type VisitCard,
  type VisitCardSource,
} from "./visit-cards";

export interface DimensionAggregateCursor {
  /** The first two values are the concrete ORDER BY metrics. */
  readonly primary: number;
  readonly secondary: number;
  readonly value: string;
}

export interface SessionPathDimensionCursor {
  readonly views: number;
  readonly value: string;
  /** Present on cursors created for visitor-sorted session paths. */
  readonly visitors?: number;
}

export type DimensionPageSortKey = "views" | "sessions" | "visitors";

function dimensionSortKey(
  value: DimensionPageSortKey | undefined,
): DimensionPageSortKey {
  return value === "visitors" || value === "sessions" ? value : "views";
}

function dimensionSortDirection(
  value: "asc" | "desc" | undefined,
): "asc" | "desc" {
  return value === "asc" ? "asc" : "desc";
}

function dimensionSortColumns(sortBy: DimensionPageSortKey): {
  primary: DimensionPageSortKey;
  secondary: DimensionPageSortKey;
} {
  if (sortBy === "visitors") return { primary: "visitors", secondary: "views" };
  if (sortBy === "sessions") return { primary: "sessions", secondary: "views" };
  return { primary: "views", secondary: "sessions" };
}

function dimensionCursor(value: unknown): DimensionAggregateCursor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  return hasExactKeys(candidate, ["primary", "secondary", "value"]) &&
    typeof candidate.primary === "number" &&
    Number.isFinite(candidate.primary) &&
    typeof candidate.secondary === "number" &&
    Number.isFinite(candidate.secondary) &&
    typeof candidate.value === "string"
    ? (candidate as unknown as DimensionAggregateCursor)
    : null;
}

function sessionPathDimensionCursor(
  value: unknown,
): SessionPathDimensionCursor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (
    hasExactKeys(candidate, ["views", "value"]) &&
    typeof candidate.views === "number" &&
    Number.isFinite(candidate.views) &&
    typeof candidate.value === "string"
  ) {
    return candidate as unknown as SessionPathDimensionCursor;
  }
  return hasExactKeys(candidate, ["views", "visitors", "value"]) &&
    typeof candidate.views === "number" &&
    Number.isFinite(candidate.views) &&
    typeof candidate.visitors === "number" &&
    Number.isFinite(candidate.visitors) &&
    typeof candidate.value === "string"
    ? (candidate as unknown as SessionPathDimensionCursor)
    : null;
}

type SessionPathKind = "entry" | "exit";

function dimensionCursorBinding(
  operation: string,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  selectExpr: string,
  search?: string,
  audience: QueryAudience = "private-dashboard",
  sortBy: DimensionPageSortKey = "views",
  sortDirection: "asc" | "desc" = "desc",
): Promise<string> {
  return paginationBindingForWindow(window, [
    `analytics-${operation}-v1`,
    audience,
    siteId,
    window.startMs,
    window.endExclusiveMs,
    window.timeZone,
    filterFingerprint(filters, analyticsFilterRegistry),
    effectiveScopeForPagination(filters),
    selectExpr,
    search?.trim().toLowerCase() ?? "",
    sortBy,
    sortDirection,
  ]);
}

function scopedVisitDataset(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): ScopedDatasetSql | null {
  return scopedDatasetFor(siteId, window, filters);
}

export async function queryDimensionFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  selectExpr: string,
  options?: {
    excludeEmpty?: boolean;
    search?: string;
    sortBy?: DimensionPageSortKey;
    sortDirection?: "asc" | "desc";
  },
  diagnostics?: D1ReadDiagnostics,
): Promise<DimensionRow[]> {
  const scopedDataset = scopedDatasetFor(siteId, window, filters, undefined, {
    inlineVisitEvidence: true,
  });
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const sortBy = dimensionSortKey(options?.sortBy);
  const sortDirection = dimensionSortDirection(options?.sortDirection);
  const { primary, secondary } = dimensionSortColumns(sortBy);
  const limitClause = limit > 0 ? "\nLIMIT ?" : "";
  const sql = `
WITH
${scopedDataset?.ctes ?? buildVisitSourceCte()},
filtered_visits AS (
  SELECT *
  FROM ${scopedDataset?.visitRelation ?? "visit_source"}
  ${filter?.clause ?? ""}
),
dimension_rollup AS (
${
  usesSessionEntryAttribution(selectExpr)
    ? sessionEntryRollupSql("filtered_visits", selectExpr)
    : `  SELECT
    COALESCE(${selectExpr}, '') AS value,
    count(*) AS views,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM filtered_visits
  GROUP BY value`
}
)
SELECT value, views, sessions, visitors
FROM dimension_rollup
${options?.excludeEmpty ? "WHERE TRIM(value) != ''" : ""}
${options?.search ? `${options?.excludeEmpty ? "AND" : "WHERE"} LOWER(value) LIKE ? ESCAPE '\\'` : ""}
ORDER BY ${primary} ${sortDirection}, ${secondary} ${sortDirection}, value ASC
${limitClause}
`;
  return (
    await queryD1All<Record<string, unknown>>(
      env,
      sql,
      [
        ...(scopedDataset
          ? scopedDataset.bindings.map((binding) => binding.value)
          : [
              ...visitSourceBindings(siteId, window),
              ...(filter?.bindings ?? []),
            ]),
        ...(options?.search
          ? [
              `%${options.search
                .trim()
                .toLowerCase()
                .replaceAll("\\", "\\\\")
                .replaceAll("%", "\\%")
                .replaceAll("_", "\\_")}%`,
            ]
          : []),
        ...(limit > 0 ? [limit] : []),
      ],
      diagnostics,
    )
  ).map((row) => ({
    value: String(row.value ?? ""),
    views: Number(row.views ?? 0),
    sessions: Number(row.sessions ?? 0),
    visitors: Number(row.visitors ?? 0),
  }));
}

type DimensionPageOptions = {
  excludeEmpty?: boolean;
  search?: string;
  sortBy?: DimensionPageSortKey;
  sortDirection?: "asc" | "desc";
  includeTotalViews?: boolean;
};
type DimensionBinding = string | number | null;
type DimensionRawRow = Record<string, unknown>;

interface DimensionPagePlan {
  readonly sourceCtes: string;
  readonly sourceRelation: string;
  readonly sourceWhere: string;
  readonly sourceBindings: DimensionBinding[];
  readonly selectExpr: string;
  readonly includeTotalViews: boolean;
  readonly pageWhere: string;
  readonly pageBindings: DimensionBinding[];
  readonly orderBy: string;
  readonly primary: DimensionPageSortKey;
  readonly secondary: DimensionPageSortKey;
  readonly sortDirection: "asc" | "desc";
  readonly limit: number;
}

function dimensionPagePlan(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  selectExpr: string,
  options?: DimensionPageOptions,
  cursor?: DimensionAggregateCursor | null,
): { plan: DimensionPagePlan; dataset: ScopedDatasetSql | null } {
  const dataset = scopedDatasetFor(siteId, window, filters, undefined, {
    inlineVisitEvidence: true,
  });
  const filter = dataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const sortDirection = dimensionSortDirection(options?.sortDirection);
  const { primary, secondary } = dimensionSortColumns(
    dimensionSortKey(options?.sortBy),
  );
  const operator = sortDirection === "asc" ? ">" : "<";
  const cursorClause = cursor
    ? `
AND (
  ${primary} ${operator} ?
  OR (${primary} = ? AND ${secondary} ${operator} ?)
  OR (${primary} = ? AND ${secondary} = ? AND value > ?)
)`
    : "";
  return {
    dataset,
    plan: {
      sourceCtes: dataset?.ctes ?? buildVisitSourceCte(),
      sourceRelation: dataset?.visitRelation ?? "visit_source",
      sourceWhere: filter?.clause ?? "",
      sourceBindings: dataset
        ? dataset.bindings.map((binding) => binding.value)
        : [...visitSourceBindings(siteId, window), ...(filter?.bindings ?? [])],
      selectExpr,
      includeTotalViews: options?.includeTotalViews === true,
      pageWhere: `WHERE 1 = 1
${options?.excludeEmpty ? "AND TRIM(value) != ''" : ""}
${options?.search ? "AND LOWER(value) LIKE ? ESCAPE '\\'" : ""}
${cursorClause}`,
      pageBindings: [
        ...(options?.search
          ? [
              `%${options.search.trim().toLowerCase().replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`,
            ]
          : []),
        ...(cursor
          ? [
              cursor.primary,
              cursor.primary,
              cursor.secondary,
              cursor.primary,
              cursor.secondary,
              cursor.value,
            ]
          : []),
        limit + 1,
      ],
      orderBy: `${primary} ${sortDirection}, ${secondary} ${sortDirection}, value ASC`,
      primary,
      secondary,
      sortDirection,
      limit,
    },
  };
}

function dimensionPageSource(plan: DimensionPagePlan, shared = false): string {
  return `WITH
${plan.sourceCtes},
filtered_visits AS ${shared ? "NOT MATERIALIZED " : ""}(
  SELECT *
  FROM ${plan.sourceRelation}
  ${plan.sourceWhere}
)`;
}

function dimensionPageRollup(plan: DimensionPagePlan, name: string): string {
  return `${name} AS (
${
  usesSessionEntryAttribution(plan.selectExpr)
    ? sessionEntryRollupSql("filtered_visits", plan.selectExpr)
    : `  SELECT
    COALESCE(${plan.selectExpr}, '') AS value,
    count(*) AS views,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM filtered_visits
  GROUP BY value`
}
)`;
}

function dimensionPageSelect(plan: DimensionPagePlan, name: string): string {
  const source = plan.includeTotalViews
    ? `(SELECT value, views, sessions, visitors, SUM(views) OVER () AS total_views FROM ${name})`
    : name;
  return `SELECT value, views, sessions, visitors${plan.includeTotalViews ? ", total_views" : ""}
FROM ${source}
${plan.pageWhere}
ORDER BY ${plan.orderBy}
LIMIT ?`;
}

interface PendingDimensionPage {
  readonly plan: DimensionPagePlan;
  readonly signal?: AbortSignal;
  readonly resolve: (rows: DimensionRawRow[] | undefined) => void;
}
interface DimensionPageGroup {
  readonly env: Env;
  readonly entries: PendingDimensionPage[];
  readonly collector?: HotspotCollector;
  timer?: ReturnType<typeof setTimeout>;
}
interface PendingVisitCard {
  readonly card: VisitCard;
  readonly signal?: AbortSignal;
  readonly resolve: (rows: DimensionRawRow[] | undefined) => void;
  readonly reject: (error: unknown) => void;
}
interface VisitCardGroup {
  readonly env: Env;
  readonly source: VisitCardSource;
  readonly entries: PendingVisitCard[];
  timer?: ReturnType<typeof setTimeout>;
}
interface SessionEdgeGroup {
  readonly env: Env;
  readonly source: SessionEdgeSource;
  readonly entries: {
    readonly page: SessionEdgePage;
    readonly resolve: (rows: DimensionRawRow[] | undefined) => void;
    readonly reject: (error: unknown) => void;
  }[];
  timer?: ReturnType<typeof setTimeout>;
}
const dimensionPageBatch = new AsyncLocalStorage<{
  groups: Map<string, DimensionPageGroup>;
  visitCards: Map<string, VisitCardGroup>;
  sessionEdges: Map<string, SessionEdgeGroup>;
  audience: "api-v1" | "private-dashboard";
  maxVisitCards: number;
  collector?: HotspotCollector;
}>();
const MAX_DIMENSION_BATCH_SIZE = 4;
// The cards and the map that the overview shows first.
const MAX_VISIT_CARDS = 5;
// A late card costs a scan of its own, which takes longer than this wait.
const VISIT_CARDS_WAIT_MS = 20;
const MAX_DIMENSION_BATCH_PAGE_LIMIT = 50;

/** Only authenticated, explicitly bounded batch entry points open this scope. */
export function runWithDimensionPageBatch<T>(
  action: () => Promise<T>,
  audience: "api-v1" | "private-dashboard" = "api-v1",
  maxVisitCards = MAX_VISIT_CARDS,
): Promise<T> {
  return dimensionPageBatch.run(
    {
      groups: new Map(),
      visitCards: new Map(),
      sessionEdges: new Map(),
      audience,
      maxVisitCards,
      collector: currentHotspotCollector(currentInvocationLogger()),
    },
    action,
  );
}

async function flushDimensionPageGroup(
  group: DimensionPageGroup,
): Promise<void> {
  const active = group.entries.filter((entry) => !entry.signal?.aborted);
  for (const entry of group.entries) {
    if (entry.signal?.aborted) {
      group.collector?.recordDimensionBatch("cancelled");
      entry.resolve(undefined);
    }
  }
  if (active.length < 2) {
    for (const entry of active) {
      group.collector?.recordDimensionBatch("singleton");
      entry.resolve(undefined);
    }
    return;
  }
  let fallback: DimensionBatchOutcome = "budgetFallback";
  try {
    // Source compatibility has already been established by the group key.
    // Reuse only byte-equivalent page plans; each caller still maps and signs
    // its own response. No materialization or cross-request caching is needed.
    const unique: PendingDimensionPage[] = [];
    const slots = new Map<string, number>();
    const entrySlots = active.map((entry) => {
      const { plan } = entry;
      const key = JSON.stringify([
        plan.selectExpr,
        plan.includeTotalViews,
        plan.pageWhere,
        plan.pageBindings,
        plan.orderBy,
        plan.limit,
      ]);
      const existing = slots.get(key);
      if (existing !== undefined) return existing;
      const slot = unique.length;
      slots.set(key, slot);
      unique.push(entry);
      return slot;
    });
    const first = unique[0]!.plan;
    const ctes = unique.flatMap(({ plan }, index) => [
      dimensionPageRollup(plan, `dimension_rollup_${index}`),
      `dimension_page_${index} AS (${dimensionPageSelect(plan, `dimension_rollup_${index}`)})`,
    ]);
    const hasTotalViews = unique.some(({ plan }) => plan.includeTotalViews);
    const totalViewsColumn = hasTotalViews ? ", total_views" : "";
    const union = unique
      .map(
        ({ plan }, index) =>
          `SELECT ${index} AS slot, value, views, sessions, visitors${hasTotalViews ? (plan.includeTotalViews ? ", total_views" : ", NULL AS total_views") : ""} FROM dimension_page_${index}`,
      )
      .join("\nUNION ALL\n");
    // Each page has already applied its own cursor, ORDER BY and LIMIT.
    // The outer order must reproduce that page's order, not the first card's.
    // COUNT metrics are nonnegative integers, so negation preserves descending
    // order without relying on JS string collation or unstable SQL row order.
    const uniform = unique.every(({ plan }) => plan.orderBy === first.orderBy);
    const sortCase = (key: "primary" | "secondary") =>
      `CASE slot ${unique.map(({ plan }, index) => `WHEN ${index} THEN ${plan.sortDirection === "desc" ? "-" : ""}${plan[key]}`).join(" ")} END`;
    const sql = `${dimensionPageSource(first, true)},
${ctes.join(",\n")}
${uniform ? `${union}\nORDER BY slot ASC, ${first.orderBy}` : `SELECT slot, value, views, sessions, visitors${totalViewsColumn} FROM (\n${union}\n)\nORDER BY slot ASC, ${sortCase("primary")} ASC, ${sortCase("secondary")} ASC, value ASC`}`;
    const bindings = [
      ...first.sourceBindings,
      ...unique.flatMap(({ plan }) => plan.pageBindings),
    ];
    assertD1StatementBudget({ sql, bindings });
    fallback = "queryFallback";
    const rows = await queryD1All<DimensionRawRow>(
      group.env,
      sql,
      bindings,
      undefined,
      { id: "analytics.dimension.batch", variant: "raw.filtered" },
    );
    fallback = "resultFallback";
    const pages = unique.map(() => [] as DimensionRawRow[]);
    for (const row of rows) {
      const slot = row.slot;
      if (
        typeof slot !== "number" ||
        !Number.isInteger(slot) ||
        slot < 0 ||
        slot >= unique.length
      ) {
        throw new Error("invalid_dimension_batch_slot");
      }
      const page = pages[slot]!;
      if (page.length >= unique[slot]!.plan.limit + 1)
        throw new Error("invalid_dimension_batch_size");
      page.push(row);
    }
    group.collector?.recordDimensionBatch(
      active.length === 2
        ? "merged2"
        : active.length === 3
          ? "merged3"
          : "merged4",
      active.length,
    );
    active.forEach((entry, index) => entry.resolve(pages[entrySlots[index]!]!));
  } catch {
    group.collector?.recordDimensionBatch(fallback, active.length);
    // Retry independently in each caller's own query context. No completed
    // child is executed twice.
    for (const entry of active) entry.resolve(undefined);
  }
}

function enqueueDimensionPage(
  env: Env,
  key: string,
  plan: DimensionPagePlan,
  signal?: AbortSignal,
): Promise<DimensionRawRow[] | undefined> | undefined {
  const scope = dimensionPageBatch.getStore();
  if (!scope || signal?.aborted) return undefined;
  let group = scope.groups.get(key);
  if (group && group.env.DB !== env.DB) {
    scope.collector?.recordDimensionBatch("dbMismatch");
    return undefined;
  }
  if (!group) {
    group = { env, entries: [], collector: scope.collector };
    scope.groups.set(key, group);
    const pending = group;
    group.timer = setTimeout(() => {
      scope.groups.delete(key);
      void flushDimensionPageGroup(pending);
    }, 5);
  }
  const pending = group;
  const result = new Promise<DimensionRawRow[] | undefined>((resolve) => {
    pending.entries.push({ plan, signal, resolve });
  });
  if (pending.entries.length === MAX_DIMENSION_BATCH_SIZE) {
    clearTimeout(pending.timer);
    scope.groups.delete(key);
    void flushDimensionPageGroup(pending);
  }
  return result;
}

async function flushVisitCards(
  group: VisitCardGroup,
  collector?: HotspotCollector,
): Promise<void> {
  const active = group.entries.filter((entry) => !entry.signal?.aborted);
  const separately = (outcome: DimensionBatchOutcome, items = 1) => {
    collector?.recordDimensionBatch(outcome, items);
    for (const entry of active) entry.resolve(undefined);
  };
  for (const entry of group.entries) {
    if (entry.signal?.aborted) {
      collector?.recordDimensionBatch("cancelled");
      entry.resolve(undefined);
    }
  }
  if (active.length === 0) return;
  // The metrics know groups of up to four.
  const items = Math.min(active.length, 4);
  const plan = buildVisitCardsSql(
    group.source,
    active.map((entry) => entry.card),
  );
  if (!plan)
    return separately(
      group.source.filtered ? "singleton" : "unfiltered",
      items,
    );
  let fallback: DimensionBatchOutcome = "budgetFallback";
  try {
    const { sql } = plan;
    const bindings = [...plan.bindings];
    assertD1StatementBudget({ sql, bindings });
    fallback = "queryFallback";
    const rows = await runWithQueryIdentity(
      { id: "analytics.dimension", variant: "batch" },
      () => queryD1All<DimensionRawRow>(group.env, sql, bindings),
    );
    const pages = active.map(() => [] as DimensionRawRow[]);
    for (const row of rows) pages[Number(row.slot)]!.push(row);
    collector?.recordDimensionBatch(
      items === 4 ? "merged4" : items === 3 ? "merged3" : "merged2",
      items,
    );
    active.forEach((entry, index) => entry.resolve(pages[index]!));
  } catch (error) {
    // Each card on its own would ask an overloaded D1 for several times as much.
    if (isD1Overload(error)) {
      collector?.recordDimensionBatch(fallback, items);
      for (const entry of active) entry.reject(error);
    } else separately(fallback, items);
  }
}

/**
 * Read a card of a report together with the other cards of this request.
 * Resolves to undefined when the card has to be read alone.
 */
export async function readWithVisitCards(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  card: VisitCard,
  audience: QueryAudience,
  signal?: AbortSignal,
): Promise<DimensionRawRow[] | undefined> {
  const scope = dimensionPageBatch.getStore();
  if (!scope || scope.audience !== audience || signal?.aborted)
    return undefined;
  const dataset = scopedDatasetFor(siteId, window, filters, undefined, {
    inlineVisitEvidence: true,
  });
  if (filters.root && !dataset) return undefined;
  const source: VisitCardSource = {
    ctes: dataset?.ctes ?? buildVisitSourceCte(),
    relation: dataset?.visitRelation ?? "visit_source",
    bindings:
      dataset?.bindings.map((binding) => binding.value) ??
      visitSourceBindings(siteId, window),
    filtered: filters.root !== null,
  };
  const key = JSON.stringify([
    siteId,
    window.startMs,
    window.endExclusiveMs,
    source,
  ]);
  let group = scope.visitCards.get(key);
  if (group && group.env.DB !== env.DB) {
    scope.collector?.recordDimensionBatch("dbMismatch");
    return undefined;
  }
  const flush = (current: VisitCardGroup) => {
    clearTimeout(current.timer);
    scope.visitCards.delete(key);
    void flushVisitCards(current, scope.collector);
  };
  if (!group) {
    const created: VisitCardGroup = { env, source, entries: [] };
    created.timer = setTimeout(() => flush(created), VISIT_CARDS_WAIT_MS);
    scope.visitCards.set(key, created);
    group = created;
  }
  const { entries } = group;
  const rows = new Promise<DimensionRawRow[] | undefined>((resolve, reject) => {
    entries.push({ card, signal, resolve, reject });
  });
  if (entries.length === scope.maxVisitCards) flush(group);
  return rows;
}

/** Keyset-paginated variant for browsable dimension values. */
export async function queryDimensionPageFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  selectExpr: string,
  options?: DimensionPageOptions,
  cursor?: DimensionAggregateCursor | null,
  diagnostics?: D1ReadDiagnostics,
  audience: QueryAudience = "private-dashboard",
  batch?: { readonly signal?: AbortSignal },
): Promise<PageResult<DimensionRow> & { readonly totalViews?: number }> {
  const { plan, dataset } = dimensionPagePlan(
    siteId,
    window,
    filters,
    limit,
    selectExpr,
    options,
    cursor,
  );
  let rows: DimensionRawRow[] | undefined;
  const batchScope = batch ? dimensionPageBatch.getStore() : undefined;
  if (batch && !diagnostics && inVisitReportBatch()) {
    rows = [
      ...(await readVisitReport(
        env,
        siteId,
        window,
        filters,
        visitTableReport({
          ...plan,
          page: (rollup) => dimensionPageSelect(plan, rollup),
        }),
      )),
    ];
  } else if (batchScope) {
    const skipped: DimensionBatchOutcome | undefined = batch?.signal?.aborted
      ? "cancelled"
      : diagnostics
        ? "diagnostics"
        : audience !== batchScope.audience
          ? "audience"
          : filters.root && !dataset
            ? "unprepared"
            : filters.root &&
                audience === "api-v1" &&
                dataset?.scope === "event" &&
                !dataset.materializedEventFacts
              ? "eventScope"
              : !Number.isInteger(limit) ||
                  limit < 1 ||
                  limit >
                    (batchScope.audience === "private-dashboard"
                      ? 100
                      : MAX_DIMENSION_BATCH_PAGE_LIMIT)
                ? "pageLimit"
                : undefined;
    if (skipped) batchScope.collector?.recordDimensionBatch(skipped);
    else if (!filters.root || audience === "private-dashboard") {
      rows = await readWithVisitCards(
        env,
        siteId,
        window,
        filters,
        {
          kind: "table",
          table: {
            ...plan,
            page: (rollup) => dimensionPageSelect(plan, rollup),
          },
        },
        audience,
        batch?.signal,
      );
    } else {
      const key = JSON.stringify([
        siteId,
        audience,
        window.startMs,
        window.endExclusiveMs,
        window.timeZone,
        dataset!.scope,
        filterFingerprint(filters, analyticsFilterRegistry),
        plan.sourceCtes,
        plan.sourceRelation,
        plan.sourceWhere,
        plan.sourceBindings,
      ]);
      const pending = enqueueDimensionPage(env, key, plan, batch?.signal);
      if (pending) rows = await pending;
    }
  }
  if (batch?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  rows ??= await queryD1All<DimensionRawRow>(
    env,
    `${dimensionPageSource(plan)},
${dimensionPageRollup(plan, "dimension_rollup")}
${dimensionPageSelect(plan, "dimension_rollup")}`,
    [...plan.sourceBindings, ...plan.pageBindings],
    diagnostics,
  );
  if (batch?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const sortBy = dimensionSortKey(options?.sortBy);
  const sortDirection = dimensionSortDirection(options?.sortDirection);
  const { primary, secondary } = dimensionSortColumns(sortBy);

  const mapped = rows.map((row) => ({
    value: String(row.value ?? ""),
    views: Number(row.views ?? 0),
    sessions: Number(row.sessions ?? 0),
    visitors: Number(row.visitors ?? 0),
  }));
  const page = pageResult(mapped, limit);
  const binding = await dimensionCursorBinding(
    "dimensions",
    siteId,
    window,
    filters,
    selectExpr,
    options?.search,
    audience,
    sortBy,
    sortDirection,
  );
  const nextCursor =
    page.hasMore && page.last
      ? await encodePageCursor(env, binding, {
          primary: page.last[primary],
          secondary: page.last[secondary],
          value: page.last.value,
        })
      : null;
  const totalViews = rows[0]?.total_views;
  return {
    items: page.rows,
    pagination: {
      limit,
      returned: page.rows.length,
      hasMore: page.hasMore,
      nextCursor,
    },
    ...(plan.includeTotalViews &&
    typeof totalViews === "number" &&
    Number.isSafeInteger(totalViews) &&
    totalViews >= 0
      ? { totalViews }
      : {}),
  };
}

export async function decodeDimensionCursor(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  selectExpr: string,
  search?: string,
  cursor?: string | null,
  audience: QueryAudience = "private-dashboard",
  sortBy: DimensionPageSortKey = "views",
  sortDirection: "asc" | "desc" = "desc",
): Promise<DimensionAggregateCursor | null> {
  return decodePageCursor<DimensionAggregateCursor>(
    env,
    await dimensionCursorBinding(
      "dimensions",
      siteId,
      window,
      filters,
      selectExpr,
      search,
      audience,
      sortBy,
      sortDirection,
    ),
    cursor,
    "dimensions",
    dimensionCursor,
  );
}

/** Entry-only reads need just one ranking window. Exit and combined reads
 * share that order and take the final pathname while retaining the first
 * visit's visitor identity.
 */
export function sessionEdgeRankingSql(includeExit: boolean): string {
  const first = `ROW_NUMBER() OVER (
      PARTITION BY vs.session_id
      ORDER BY vs.started_at ASC, vs.visit_id ASC
    ) AS first_rank`;
  if (!includeExit) return first;
  return (
    first +
    `,
    LAST_VALUE(TRIM(COALESCE(vs.pathname, ''))) OVER (
      PARTITION BY vs.session_id
      ORDER BY vs.started_at ASC, vs.visit_id ASC
      ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
    ) AS last_path`
  );
}

function sessionEdgeSource(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): SessionEdgeSource {
  const dataset =
    scopedVisitDataset(siteId, window, filters) ??
    scopedDatasetForUnpreparedReader(
      "dimension",
      siteId,
      window,
      filters,
      "session",
    );
  if (dataset)
    return {
      ctes: dataset.ctes,
      relation: dataset.visitRelation,
      filterClause: "",
      bindings: dataset.bindings.map((binding) => binding.value),
    };
  const filter = buildVisitFilterSql(filters, "visit_source", { window });
  return {
    ctes: buildVisitSourceCte(),
    relation: "visit_source",
    filterClause: filter.clause,
    bindings: [...visitSourceBindings(siteId, window), ...filter.bindings],
  };
}

function sessionEdgePage(
  edge: SessionEdge,
  limit: number,
  search: string | undefined,
  sortBy: DimensionPageSortKey,
  sortDirection: "asc" | "desc",
  cursor?: SessionPathDimensionCursor | null,
): SessionEdgePage {
  const operator = sortDirection === "asc" ? ">" : "<";
  const cursorClause = !cursor
    ? ""
    : sortBy === "visitors"
      ? `
AND (
  visitors ${operator} ?
  OR (visitors = ? AND views ${operator} ?)
  OR (visitors = ? AND views = ? AND value > ?)
)`
      : `AND (${sortBy} ${operator} ? OR (${sortBy} = ? AND value > ?))`;
  const visitors = cursor && (cursor.visitors ?? cursor.views);
  return {
    edge,
    where: `${search ? "AND LOWER(value) LIKE ? ESCAPE '\\'" : ""}
${cursorClause}`,
    orderBy: `${sortBy} ${sortDirection}, ${sortBy === "visitors" ? `views ${sortDirection}, ` : ""}value ASC`,
    limited: limit > 0,
    bindings: [
      ...(search
        ? [
            `%${search
              .trim()
              .toLowerCase()
              .replaceAll("\\", "\\\\")
              .replaceAll("%", "\\%")
              .replaceAll("_", "\\_")}%`,
          ]
        : []),
      ...(!cursor
        ? []
        : sortBy === "visitors"
          ? [
              visitors!,
              visitors!,
              cursor.views,
              visitors!,
              cursor.views,
              cursor.value,
            ]
          : [cursor.views, cursor.views, cursor.value]),
      ...(limit > 0 ? [limit] : []),
    ],
  };
}

export async function querySessionPathDimensionFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  kind: SessionEdge,
  diagnostics?: D1ReadDiagnostics,
  search?: string,
  sortBy: DimensionPageSortKey = "views",
  sortDirection: "asc" | "desc" = "desc",
): Promise<DimensionRow[]> {
  const { sql, bindings } = buildSessionEdgePagesSql(
    sessionEdgeSource(siteId, window, filters),
    [
      sessionEdgePage(
        kind,
        limit,
        search,
        dimensionSortKey(sortBy),
        dimensionSortDirection(sortDirection),
      ),
    ],
  );
  return (
    await queryD1All<Record<string, unknown>>(env, sql, bindings, diagnostics)
  ).map((row) => ({
    value: String(row.value ?? ""),
    views: Number(row.views ?? 0),
    sessions: Number(row.sessions ?? 0),
    visitors: Number(row.visitors ?? 0),
  }));
}

async function flushSessionEdges(
  { env, source, entries }: SessionEdgeGroup,
  collector?: HotspotCollector,
): Promise<void> {
  const separately = (outcome: DimensionBatchOutcome) => {
    collector?.recordDimensionBatch(outcome, entries.length);
    for (const entry of entries) entry.resolve(undefined);
  };
  if (entries.length < 2) return separately("singleton");
  let fallback: DimensionBatchOutcome = "budgetFallback";
  try {
    const { sql, bindings } = buildSessionEdgePagesSql(
      source,
      entries.map((entry) => entry.page),
    );
    assertD1StatementBudget({ sql, bindings });
    fallback = "queryFallback";
    const rows = await runWithQueryIdentity(
      { id: "analytics.dimension", variant: "batch" },
      () => queryD1All<DimensionRawRow>(env, sql, bindings),
    );
    collector?.recordDimensionBatch("merged2", 2);
    entries.forEach((entry, slot) =>
      entry.resolve(rows.filter((row) => Number(row.slot) === slot)),
    );
  } catch (error) {
    // Each ranking on its own would ask an overloaded D1 for twice as much.
    if (isD1Overload(error)) {
      collector?.recordDimensionBatch(fallback, entries.length);
      for (const entry of entries) entry.reject(error);
    } else separately(fallback);
  }
}

/** The entry and the exit pages of a request come from the same sessions.
 * Resolves to undefined when a ranking has to be read alone. */
function readWithSessionEdges(
  env: Env,
  source: SessionEdgeSource,
  page: SessionEdgePage,
  audience: QueryAudience,
): Promise<DimensionRawRow[] | undefined> | undefined {
  const scope = dimensionPageBatch.getStore();
  if (!scope || scope.audience !== audience) return undefined;
  const key = JSON.stringify(source);
  let group = scope.sessionEdges.get(key);
  if (group && group.env.DB !== env.DB) {
    scope.collector?.recordDimensionBatch("dbMismatch");
    return undefined;
  }
  const flush = (current: SessionEdgeGroup) => {
    clearTimeout(current.timer);
    scope.sessionEdges.delete(key);
    void flushSessionEdges(current, scope.collector);
  };
  if (!group) {
    const created: SessionEdgeGroup = { env, source, entries: [] };
    created.timer = setTimeout(() => flush(created), VISIT_CARDS_WAIT_MS);
    scope.sessionEdges.set(key, created);
    group = created;
  }
  const { entries } = group;
  const rows = new Promise<DimensionRawRow[] | undefined>((resolve, reject) => {
    entries.push({ page, resolve, reject });
  });
  if (entries.length === 2) flush(group);
  return rows;
}

export async function querySessionPathDimensionPageFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  kind: SessionPathKind,
  diagnostics?: D1ReadDiagnostics,
  search?: string,
  cursor?: SessionPathDimensionCursor | null,
  audience: QueryAudience = "private-dashboard",
  sortBy: DimensionPageSortKey = "views",
  sortDirection: "asc" | "desc" = "desc",
): Promise<PageResult<DimensionRow>> {
  const effectiveSortBy = dimensionSortKey(sortBy);
  const effectiveSortDirection = dimensionSortDirection(sortDirection);
  const source = sessionEdgeSource(siteId, window, filters);
  const edgePage = sessionEdgePage(
    kind,
    limit + 1,
    search,
    effectiveSortBy,
    effectiveSortDirection,
    cursor,
  );
  let rows = diagnostics
    ? undefined
    : await readWithSessionEdges(env, source, edgePage, audience);
  if (!rows) {
    const { sql, bindings } = buildSessionEdgePagesSql(source, [edgePage]);
    rows = await queryD1All<DimensionRawRow>(env, sql, bindings, diagnostics);
  }
  const mapped = rows.map((row) => ({
    value: String(row.value ?? ""),
    views: Number(row.views ?? 0),
    sessions: Number(row.sessions ?? 0),
    visitors: Number(row.visitors ?? 0),
  }));
  const page = pageResult(mapped, limit);
  const binding = await paginationBindingForWindow(window, [
    `analytics-session-${kind}-v1`,
    siteId,
    window.startMs,
    window.endExclusiveMs,
    window.timeZone,
    filterFingerprint(filters, analyticsFilterRegistry),
    effectiveScopeForPagination(filters),
    search?.trim().toLowerCase() ?? "",
    audience,
    effectiveSortBy,
    effectiveSortDirection,
  ]);
  const nextCursor =
    page.hasMore && page.last
      ? await encodePageCursor(
          env,
          binding,
          effectiveSortBy === "visitors"
            ? {
                views: page.last.views,
                visitors: page.last.visitors,
                value: page.last.value,
              }
            : { views: page.last.views, value: page.last.value },
        )
      : null;
  return {
    items: page.rows,
    pagination: {
      limit,
      returned: page.rows.length,
      hasMore: page.hasMore,
      nextCursor,
    },
  };
}

export async function decodeSessionPathDimensionCursor(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  kind: SessionPathKind,
  search?: string,
  cursor?: string | null,
  audience: QueryAudience = "private-dashboard",
  sortBy: DimensionPageSortKey = "views",
  sortDirection: "asc" | "desc" = "desc",
): Promise<SessionPathDimensionCursor | null> {
  const effectiveSortBy = dimensionSortKey(sortBy);
  const effectiveSortDirection = sortDirection === "asc" ? "asc" : "desc";
  const decoded = await decodePageCursor<SessionPathDimensionCursor>(
    env,
    await paginationBindingForWindow(window, [
      `analytics-session-${kind}-v1`,
      siteId,
      window.startMs,
      window.endExclusiveMs,
      window.timeZone,
      filterFingerprint(filters, analyticsFilterRegistry),
      effectiveScopeForPagination(filters),
      search?.trim().toLowerCase() ?? "",
      audience,
      effectiveSortBy,
      effectiveSortDirection,
    ]),
    cursor,
    "session-dimension",
    sessionPathDimensionCursor,
  );
  return effectiveSortBy === "visitors" &&
    decoded &&
    decoded.visitors === undefined
    ? null
    : decoded;
}

export async function queryVisitDimensionFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  selectExpr: string,
  options?: {
    excludeEmpty?: boolean;
    search?: string;
    sortBy?: DimensionPageSortKey;
    sortDirection?: "asc" | "desc";
  },
  diagnostics?: D1ReadDiagnostics,
): Promise<DimensionRow[]> {
  return queryDimensionFromD1(
    env,
    siteId,
    window,
    filters,
    limit,
    selectExpr,
    options,
    diagnostics,
  );
}

export async function querySessionBoundaryDimensionFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  kind: "entry" | "exit",
  diagnostics?: D1ReadDiagnostics,
  search?: string,
  sortBy: DimensionPageSortKey = "views",
  sortDirection: "asc" | "desc" = "desc",
): Promise<DimensionRow[]> {
  return querySessionPathDimensionFromD1(
    env,
    siteId,
    window,
    filters,
    limit,
    kind,
    diagnostics,
    search,
    sortBy,
    sortDirection,
  );
}

export async function queryPageTabsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
): Promise<{
  path: DimensionRow[];
  title: DimensionRow[];
  hostname: DimensionRow[];
  entry: DimensionRow[];
  exit: DimensionRow[];
}> {
  const preparedDataset = scopedVisitDataset(siteId, window, filters);
  const expandedDataset =
    preparedDataset ??
    scopedDatasetForUnpreparedReader(
      "pages",
      siteId,
      window,
      filters,
      "session",
    );
  const scopedDataset = preparedDataset ?? expandedDataset;
  const filter = preparedDataset
    ? null
    : buildVisitFilterSql(filters, "rv", { window });
  const observationVisitRelation = preparedDataset
    ? preparedDataset.visitRelation
    : expandedDataset
      ? "scope_raw_visits"
      : "visit_source";
  const edgeVisitRelation =
    preparedDataset || !expandedDataset
      ? "filtered_visits"
      : expandedDataset.visitRelation;
  const visitSource = buildVisitSourceCte().replace(
    "visit_source AS (",
    "visit_source AS MATERIALIZED (",
  );
  const sql = `
WITH
${scopedDataset?.ctes ?? visitSource},
filtered_visits AS MATERIALIZED (
  SELECT
    visitor_id,
    session_id,
    started_at,
    visit_id,
    TRIM(COALESCE(pathname, '')) AS pathname,
    TRIM(COALESCE(title, '')) AS title,
    TRIM(COALESCE(hostname, '')) AS hostname
  FROM ${observationVisitRelation} rv
  ${filter?.clause ?? ""}
),
ranked_session_visits AS (
  SELECT
    vs.session_id,
    vs.visitor_id,
    TRIM(COALESCE(vs.pathname, '')) AS pathname,
    ${sessionEdgeRankingSql(true)}
  FROM ${edgeVisitRelation} vs
  WHERE vs.session_id != '' AND TRIM(COALESCE(vs.pathname, '')) != ''
),
session_edges AS (
  SELECT session_id, visitor_id, pathname AS entry, last_path AS exit
  FROM ranked_session_visits
  WHERE first_rank = 1
),
card_rows AS (
  SELECT
    'path' AS card_type,
    pathname AS value,
    COUNT(*) AS views,
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END) AS sessions,
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM filtered_visits
  WHERE pathname != ''
  GROUP BY pathname
  UNION ALL
  SELECT
    'title' AS card_type,
    title AS value,
    COUNT(*) AS views,
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END) AS sessions,
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM filtered_visits
  WHERE title != ''
  GROUP BY title
  UNION ALL
  SELECT
    'hostname' AS card_type,
    hostname AS value,
    COUNT(*) AS views,
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END) AS sessions,
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM filtered_visits
  WHERE hostname != ''
  GROUP BY hostname
  UNION ALL
  SELECT
    'entry' AS card_type,
    entry AS value,
    COUNT(*) AS views,
    COUNT(*) AS sessions,
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM session_edges
  WHERE entry != ''
  GROUP BY entry
  UNION ALL
  SELECT
    'exit' AS card_type,
    exit AS value,
    COUNT(*) AS views,
    COUNT(*) AS sessions,
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM session_edges
  WHERE exit != ''
  GROUP BY exit
),
ranked_cards AS (
  SELECT
    card_type,
    value,
    views,
    sessions,
    visitors,
    ROW_NUMBER() OVER (
      PARTITION BY card_type
      ORDER BY views DESC, sessions DESC, value ASC
    ) AS card_rank
  FROM card_rows
)
SELECT card_type AS cardType, value, views, sessions, visitors
FROM ranked_cards
WHERE card_rank <= ?
ORDER BY card_type ASC, card_rank ASC
`;
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...(scopedDataset
      ? scopedDataset.bindings.map((binding) => binding.value)
      : [...visitSourceBindings(siteId, window)]),
    ...(filter?.bindings ?? []),
    limit,
  ]);
  const byCard = new Map<string, DimensionRow[]>();
  for (const row of rows) {
    const card = String(row.cardType ?? "");
    const values = byCard.get(card) ?? [];
    values.push({
      value: String(row.value ?? ""),
      views: Number(row.views ?? 0),
      sessions: Number(row.sessions ?? 0),
      visitors: Number(row.visitors ?? 0),
    });
    byCard.set(card, values);
  }
  return {
    path: byCard.get("path") ?? [],
    title: byCard.get("title") ?? [],
    hostname: byCard.get("hostname") ?? [],
    entry: byCard.get("entry") ?? [],
    exit: byCard.get("exit") ?? [],
  };
}

export async function queryReferrersFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  includeFullUrl: boolean,
  diagnostics?: D1ReadDiagnostics,
  search?: string,
): Promise<ReferrerRow[]> {
  const scopedDataset = scopedVisitDataset(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const keyExpr = includeFullUrl ? "referrer_url" : "referrer_host";
  const sql = `
WITH
${scopedDataset?.ctes ?? buildVisitSourceCte()},
filtered_visits AS (
  SELECT *
  FROM ${scopedDataset?.visitRelation ?? "visit_source"}
  ${filter?.clause ?? ""}
)
, source_rollup AS (
${sessionEntryRollupSql("filtered_visits", keyExpr, "referrer")}
)
SELECT * FROM source_rollup
${search ? "WHERE LOWER(referrer) LIKE ? ESCAPE '\\'" : ""}
ORDER BY views DESC, sessions DESC, referrer ASC
LIMIT ?
`;
  return (
    await queryD1All<Record<string, unknown>>(
      env,
      sql,
      [
        ...(scopedDataset
          ? scopedDataset.bindings.map((binding) => binding.value)
          : [
              ...visitSourceBindings(siteId, window),
              ...(filter?.bindings ?? []),
            ]),
        ...(search
          ? [
              `%${search
                .trim()
                .toLowerCase()
                .replaceAll("\\", "\\\\")
                .replaceAll("%", "\\%")
                .replaceAll("_", "\\_")}%`,
            ]
          : []),
        limit,
      ],
      diagnostics,
    )
  ).map((row) => ({
    referrer: String(row.referrer ?? ""),
    views: Number(row.views ?? 0),
    sessions: Number(row.sessions ?? 0),
    visitors: Number(row.visitors ?? 0),
  }));
}

export async function queryOverviewClientDimensionsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
): Promise<ClientDimensionTabs> {
  const scopedDataset = scopedVisitDataset(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const sql = `
WITH
${scopedDataset?.ctes ?? buildVisitSourceCte()},
filtered_visits AS MATERIALIZED (
  SELECT
    session_id,
    TRIM(COALESCE(browser, '')) AS browser,
    TRIM(CASE
      WHEN TRIM(COALESCE(os, '')) != '' AND TRIM(COALESCE(os_version, '')) != ''
        THEN TRIM(os) || ' ' || TRIM(os_version)
      WHEN TRIM(COALESCE(os, '')) != '' THEN TRIM(os)
      ELSE TRIM(COALESCE(os_version, ''))
    END) AS osVersion,
    TRIM(COALESCE(device_type, '')) AS deviceType,
    TRIM(COALESCE(language, '')) AS language,
    CASE
      WHEN screen_width > 0 AND screen_height > 0
        THEN CAST(screen_width AS INTEGER) || 'x' || CAST(screen_height AS INTEGER)
      ELSE ''
    END AS screenSize
  FROM ${scopedDataset?.visitRelation ?? "visit_source"}
  ${filter?.clause ?? ""}
),
card_rows AS (
  SELECT 'browser' AS card_type, browser AS value, COUNT(*) AS views,
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END) AS sessions
  FROM filtered_visits WHERE browser != '' GROUP BY browser
  UNION ALL
  SELECT 'osVersion', osVersion, COUNT(*),
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END)
  FROM filtered_visits WHERE osVersion != '' GROUP BY osVersion
  UNION ALL
  SELECT 'deviceType', deviceType, COUNT(*),
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END)
  FROM filtered_visits WHERE deviceType != '' GROUP BY deviceType
  UNION ALL
  SELECT 'language', language, COUNT(*),
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END)
  FROM filtered_visits WHERE language != '' GROUP BY language
  UNION ALL
  SELECT 'screenSize', screenSize, COUNT(*),
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END)
  FROM filtered_visits WHERE screenSize != '' GROUP BY screenSize
),
ranked_cards AS (
  SELECT *, ROW_NUMBER() OVER (
    PARTITION BY card_type ORDER BY views DESC, sessions DESC, value ASC
  ) AS card_rank
  FROM card_rows
)
SELECT card_type AS cardType, value, views, sessions
FROM ranked_cards
WHERE card_rank <= ?
ORDER BY card_type ASC, card_rank ASC
`;
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...(scopedDataset
      ? scopedDataset.bindings.map((binding) => binding.value)
      : [...visitSourceBindings(siteId, window), ...(filter?.bindings ?? [])]),
    limit,
  ]);
  const byCard = new Map<string, DimensionRow[]>();
  for (const row of rows) {
    const values = byCard.get(String(row.cardType ?? "")) ?? [];
    values.push({
      value: String(row.value ?? ""),
      views: Number(row.views ?? 0),
      sessions: Number(row.sessions ?? 0),
      visitors: 0,
    });
    byCard.set(String(row.cardType ?? ""), values);
  }
  return {
    browser: byCard.get("browser") ?? [],
    osVersion: byCard.get("osVersion") ?? [],
    deviceType: byCard.get("deviceType") ?? [],
    language: byCard.get("language") ?? [],
    screenSize: byCard.get("screenSize") ?? [],
  };
}

export async function queryOverviewGeoDimensionsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
): Promise<GeoDimensionTabs> {
  const scopedDataset = scopedVisitDataset(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const cardSources = [
    `SELECT 'country' AS card_type, country AS value, COUNT(*) AS views,
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END) AS sessions,
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM filtered_visits WHERE country != '' GROUP BY country`,
    `SELECT 'region', region, COUNT(*),
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END),
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END)
  FROM filtered_visits WHERE region != '' GROUP BY region`,
    `SELECT 'city', city, COUNT(*),
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END),
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END)
  FROM filtered_visits WHERE city != '' GROUP BY city`,
    `SELECT 'continent', continent, COUNT(*),
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END),
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END)
  FROM filtered_visits WHERE continent != '' GROUP BY continent`,
    `SELECT 'timezone', timezone, COUNT(*),
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END),
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END)
  FROM filtered_visits WHERE timezone != '' GROUP BY timezone`,
    `SELECT 'organization', organization, COUNT(*),
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END),
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END)
  FROM filtered_visits WHERE organization != '' GROUP BY organization`,
  ];
  // D1 currently rejects compound SELECT statements with more than five terms.
  const maxCompoundTerms = 5;
  const rows = (
    await Promise.all(
      Array.from(
        { length: Math.ceil(cardSources.length / maxCompoundTerms) },
        (_, index) =>
          queryD1All<Record<string, unknown>>(
            env,
            `
WITH
${scopedDataset?.ctes ?? buildVisitSourceCte()},
filtered_visits AS MATERIALIZED (
  SELECT
    session_id,
    visitor_id,
    TRIM(COALESCE(country, '')) AS country,
    ${regionValueExpr()} AS region,
    ${cityValueExpr()} AS city,
    TRIM(COALESCE(continent, '')) AS continent,
    TRIM(COALESCE(timezone, '')) AS timezone,
    TRIM(COALESCE(as_organization, '')) AS organization
  FROM ${scopedDataset?.visitRelation ?? "visit_source"}
  ${filter?.clause ?? ""}
),
card_rows AS (
${cardSources
  .slice(index * maxCompoundTerms, (index + 1) * maxCompoundTerms)
  .join("\n  UNION ALL\n")}
),
ranked_cards AS (
  SELECT *, ROW_NUMBER() OVER (
    PARTITION BY card_type
    ORDER BY views DESC, sessions DESC, visitors DESC, value ASC
  ) AS card_rank
  FROM card_rows
)
SELECT card_type AS cardType, value, views, sessions, visitors
FROM ranked_cards
WHERE card_rank <= ?
ORDER BY card_type ASC, card_rank ASC
`,
            [
              ...(scopedDataset
                ? scopedDataset.bindings.map((binding) => binding.value)
                : [
                    ...visitSourceBindings(siteId, window),
                    ...(filter?.bindings ?? []),
                  ]),
              limit,
            ],
          ),
      ),
    )
  ).flat();
  const byCard = new Map<string, GeoTabRow[]>();
  for (const row of rows) {
    const card = String(row.cardType ?? "");
    const value = String(row.value ?? "");
    const values = byCard.get(card) ?? [];
    values.push({
      value,
      label: geoTabLabel(value, card as Parameters<typeof geoTabLabel>[1]),
      views: Number(row.views ?? 0),
      sessions: Number(row.sessions ?? 0),
      visitors: Number(row.visitors ?? 0),
    });
    byCard.set(card, values);
  }
  return {
    country: byCard.get("country") ?? [],
    region: byCard.get("region") ?? [],
    city: byCard.get("city") ?? [],
    continent: byCard.get("continent") ?? [],
    timezone: byCard.get("timezone") ?? [],
    organization: byCard.get("organization") ?? [],
  };
}

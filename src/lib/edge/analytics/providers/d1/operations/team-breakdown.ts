import "@tanstack/react-start/server-only";

import {
  analyticsFilterRegistry,
  type BreakdownItem,
  type BreakdownResult,
  effectiveScopeForPagination,
  type FilterDocument,
  filterFingerprint,
  type QueryAudience,
  scopedFilterMetadata,
} from "@/lib/edge/analytics/contract";
import type { QueryWindow } from "@/lib/edge/analytics/providers/d1/internal/core";
import { resolveCrossBreakdownDimension } from "@/lib/edge/analytics/providers/d1/internal/core-dimensions";
import {
  listTeamSites,
  queryTeamDimensionFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/team";
import type { Env } from "@/lib/edge/types";
import {
  decodePageCursor,
  encodePageCursor,
  hasExactKeys,
  type PageRequest,
  pageResponse,
  pageResult,
  paginationBinding,
} from "@/lib/pagination";

import { readSiteBreakdown } from "./site-breakdown";

export interface ReadTeamBreakdownInput {
  readonly env: Env;
  readonly teamId: string;
  readonly window: QueryWindow;
  readonly dimension: string;
  readonly limit: number;
  readonly filters: FilterDocument;
  readonly allowedSiteIds?: readonly string[];
  readonly page?: PageRequest;
  readonly audience?: QueryAudience;
}

function mergeBreakdownItems(
  results: readonly BreakdownResult[],
  limit: number,
): BreakdownResult {
  const items = new Map<string, BreakdownItem>();
  for (const result of results) {
    for (const item of result.items) {
      const current = items.get(item.key);
      items.set(
        item.key,
        current
          ? {
              ...current,
              views: current.views + item.views,
              sessions: current.sessions + item.sessions,
              visitors: current.visitors + item.visitors,
            }
          : { ...item },
      );
    }
  }
  return {
    items: [...items.values()]
      .sort(
        (left, right) =>
          right.views - left.views || left.key.localeCompare(right.key),
      )
      .slice(0, limit > 0 ? limit : undefined),
  };
}

type TeamBreakdownKey = { views: number; key: string };

function teamBreakdownKey(value: unknown): TeamBreakdownKey | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const key = value as Record<string, unknown>;
  return hasExactKeys(key, ["views", "key"]) &&
    typeof key.views === "number" &&
    Number.isSafeInteger(key.views) &&
    key.views >= 0 &&
    typeof key.key === "string"
    ? { views: key.views, key: key.key }
    : null;
}

function compareTeamBreakdown(
  left: TeamBreakdownKey,
  right: TeamBreakdownKey,
): number {
  return (
    right.views - left.views ||
    left.key.localeCompare(right.key) ||
    (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
  );
}

async function prepareTeamBreakdownPage(
  input: ReadTeamBreakdownInput,
  siteIds: readonly string[],
) {
  const page = input.page;
  if (!page) return null;
  const binding = await paginationBinding([
    "analytics-team-breakdown-v1",
    input.audience ?? "private-dashboard",
    input.teamId,
    [...siteIds].sort(),
    input.dimension,
    input.window.startMs,
    input.window.endExclusiveMs,
    input.window.timeZone,
    filterFingerprint(input.filters, analyticsFilterRegistry),
    effectiveScopeForPagination(input.filters),
  ]);
  const cursor = await decodePageCursor(
    input.env,
    binding,
    page.cursor,
    "team-breakdown",
    teamBreakdownKey,
  );
  return async (items: readonly BreakdownItem[]): Promise<BreakdownResult> => {
    // The cross-site aggregation already combines every dimension value before
    // sorting; never page independent site results before merging.
    const rows = [...items]
      .sort(compareTeamBreakdown)
      .filter((item) => !cursor || compareTeamBreakdown(item, cursor) > 0);
    const result = pageResult(rows, page.limit);
    const next =
      result.hasMore && result.last
        ? await encodePageCursor(input.env, binding, {
            views: result.last.views,
            key: result.last.key,
          })
        : null;
    return pageResponse(result.rows, page.limit, next);
  };
}

/** Aggregate site-level typed dimensions under the authenticated team policy. */
export async function readTeamBreakdown(
  input: ReadTeamBreakdownInput,
): Promise<BreakdownResult> {
  const allowed = input.allowedSiteIds ? new Set(input.allowedSiteIds) : null;
  const sites = (await listTeamSites(input.env, input.teamId)).filter(
    (site) => !allowed || allowed.has(site.id),
  );
  const paginate = await prepareTeamBreakdownPage(
    input,
    sites.map((site) => site.id),
  );
  if (sites.length === 0) return paginate ? paginate([]) : { items: [] };

  const definition = resolveCrossBreakdownDimension(input.dimension);
  // Prepared SQL filters carry a site-isolated scoped plan. Unprepared
  // non-empty filters and special session/event dimensions retain the
  // historical per-site path instead of approximating their semantics.
  if (
    definition &&
    (input.filters.root === null || scopedFilterMetadata(input.filters))
  ) {
    const rows = await queryTeamDimensionFromD1(
      input.env,
      sites.map((site) => site.id),
      input.window,
      input.filters,
      definition.labelExpr,
    );
    const items = rows.map((row) => ({
      key: row.value,
      label: row.value,
      views: row.views,
      sessions: row.sessions,
      visitors: row.visitors,
    }));
    return paginate
      ? paginate(items)
      : { items: items.slice(0, input.limit > 0 ? input.limit : undefined) };
  }

  // A non-positive limit is the internal exact-aggregate mode used by the
  // comparison engine. It intentionally omits the historical per-site top
  // candidate cut; applying a limit before the merge is not exact.
  const perSiteLimit = 0;
  const results = await Promise.all(
    sites.map((site) =>
      readSiteBreakdown({
        env: input.env,
        siteId: site.id,
        window: input.window,
        dimension: input.dimension,
        limit: perSiteLimit,
        filters: input.filters,
      }),
    ),
  );
  const merged = mergeBreakdownItems(results, paginate ? 0 : input.limit);
  return paginate ? paginate(merged.items) : merged;
}

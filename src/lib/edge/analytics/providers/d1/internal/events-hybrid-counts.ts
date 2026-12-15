import { createDatabaseRuntime } from "@/lib/db";
import { scopedFilterMetadata } from "@/lib/edge/analytics/contract";
import { readEventCounts } from "@/lib/edge/events/aggregation/hybrid";
import type { Env } from "@/lib/edge/types";

import { queryD1All } from "./core-sources";
import type { FilterDocument, QueryWindow } from "./core-types";

/**
 * Hybrid (rollup + raw) Event counts for the unfiltered read paths.
 *
 * The single interface for count reads that can be proven from
 * `event_hourly_rollups`; everything else keeps its raw statement. A count is
 * served from rollups only when all of these hold, which `readEventCounts`
 * enforces inside one SQL statement (rollups, watermark and dirty set are read
 * consistently):
 * - the whole hour is at or below `aggregated_until_hour` (published);
 * - the hour is not in `event_dirty_hours` (late or repaired facts);
 * - the rollup row carries `count_complete = 1` (an hour without rows is a
 *   proven zero, because empty hours advance the watermark only after an
 *   `events` range check).
 * Partial edge hours, the unpublished tail and dirty hours are counted from
 * `events` by index range. Event counts do not depend on time zones, so any
 * window is eligible; counts under a filter or scope are not provable from
 * rollups (they carry no per-row context) and return `null` here.
 */
export interface HybridCountOptions {
  /** Skip rollups entirely (equality tests and diagnostics). */
  readonly forceRaw?: boolean;
}

/** True when the filter document restricts nothing (no root, no scope). */
function isUnfiltered(filters: FilterDocument): boolean {
  return filters.root === null && scopedFilterMetadata(filters) === undefined;
}

/**
 * Total Events in the half-open window across every identity (ordinary and
 * system), or `null` when the count is not provable from rollups.
 */
export async function readUnfilteredEventTotal(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  options?: HybridCountOptions,
): Promise<number | null> {
  if (options?.forceRaw || !isUnfiltered(filters)) return null;
  if (!(window.startMs < window.endExclusiveMs)) return null;
  const [site] = await queryD1All<{ sitePk: number }>(
    env,
    "SELECT site_pk AS sitePk FROM site_identities WHERE site_id = ?",
    [siteId],
  );
  if (!site) return null;
  const counts = await readEventCounts(createDatabaseRuntime(env.DB), {
    sitePk: Number(site.sitePk),
    fromMs: window.startMs,
    toMs: window.endExclusiveMs,
  });
  let total = 0;
  for (const count of counts.values()) total += count;
  return total;
}

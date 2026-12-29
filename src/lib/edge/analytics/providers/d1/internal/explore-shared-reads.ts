import type { EventTargetInput } from "@/lib/edge/analytics/contract/event-identity";
import {
  currentInvocationLogger,
  type InvocationLogger,
} from "@/lib/edge/observability/logger";
import { isD1Overload } from "@/lib/edge/runtime/d1-overload";
import { sitePksFromSiteIdsSql } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";

import { queryD1All } from "./core";
import { EVENT_NAMES_SQL, eventNamesBindings } from "./core-sources";

export interface Range {
  readonly startMs: number;
  readonly endExclusiveMs: number;
}
/** What a query reads of the events in its period. */
export interface ExploreEventReads {
  /** Only these, where no other event can matter to the result. */
  readonly targets?: readonly EventTargetInput[];
  /** Whether it reads their properties. */
  readonly properties: boolean;
}
interface EventBudget {
  readonly n: number;
  readonly nodes: number;
  readonly bytes: number;
}

/** What the request that is running has read from a database already. */
interface SharedReads {
  readonly counts: Map<string, Promise<unknown>>;
  readonly pages: Map<string, unknown>;
}
const invocationReads = new WeakMap<
  InvocationLogger,
  WeakMap<object, SharedReads>
>();

function sharedReads(env: Env): SharedReads | undefined {
  const logger = currentInvocationLogger();
  if (!logger) return undefined;
  let databases = invocationReads.get(logger);
  if (!databases) invocationReads.set(logger, (databases = new WeakMap()));
  let reads = databases.get(env.DB);
  if (!reads)
    databases.set(env.DB, (reads = { counts: new Map(), pages: new Map() }));
  return reads;
}

/** Every page is cut from the same ordered groups. A request that goes on to
 * the next page gets it from the groups that its first page has read. */
export async function readExplorePages<T extends { readonly rows: unknown[] }>(
  env: Env,
  identity: readonly unknown[],
  page: { readonly limit: number; readonly continued: boolean },
  read: () => Promise<T>,
): Promise<T> {
  const pages = sharedReads(env)?.pages;
  const key = JSON.stringify(identity);
  const earlier = page.continued ? pages?.get(key) : undefined;
  if (earlier) return earlier as T;
  const result = await read();
  if (result.rows.length > page.limit) pages?.set(key, result);
  return result;
}

/** The Explore cards of a dashboard mostly ask about the same sites and
 * period. Each has to know how much it would scan, and one count tells all. */
async function countOnce<T extends object>(
  env: Env,
  sql: string,
  bindings: (string | number)[],
): Promise<T | undefined> {
  const count = async () => (await queryD1All<T>(env, sql, bindings))[0];
  const counts = sharedReads(env)?.counts;
  if (!counts) return count();
  const key = JSON.stringify([sql, bindings]);
  const shared = counts.get(key) as Promise<T | undefined> | undefined;
  if (shared)
    try {
      return await shared;
    } catch (error) {
      // One failed count must not fail the other cards, unless D1 has no room.
      if (isD1Overload(error)) throw error;
      return count();
    }
  const own = count();
  counts.set(key, own);
  own.catch(() => counts.delete(key));
  return own;
}

interface FactsSql {
  /** From FROM on. */
  readonly sql: string;
  readonly bindings: (string | number)[];
}
export function exploreVisitsSql(
  siteIds: readonly string[],
  range: Range,
): FactsSql {
  return {
    sql: `FROM visits
      WHERE site_pk IN ${sitePksFromSiteIdsSql(siteIds.length)}
        AND started_at >= ? AND started_at < ?`,
    bindings: [...siteIds, range.startMs, range.endExclusiveMs],
  };
}
export function exploreEventsSql(
  siteIds: readonly string[],
  range: Range,
  targets?: readonly EventTargetInput[],
): FactsSql {
  return {
    sql: `FROM events
      WHERE site_pk IN ${sitePksFromSiteIdsSql(siteIds.length)}
        AND occurred_at >= ? AND occurred_at < ?${
          targets ? ` AND event_name_id ${EVENT_NAMES_SQL}` : ""
        }`,
    bindings: [
      ...siteIds,
      range.startMs,
      range.endExclusiveMs,
      ...(targets ? eventNamesBindings(siteIds, targets) : []),
    ],
  };
}

/** The visits of a period, counted up to one more than `limit`. */
export async function countExploreVisits(
  env: Env,
  siteIds: readonly string[],
  range: Range,
  limit: number,
): Promise<number | undefined> {
  const { sql, bindings } = exploreVisitsSql(siteIds, range);
  const row = await countOnce<{ n: number }>(
    env,
    `SELECT count(*) AS n FROM (SELECT 1 ${sql} LIMIT ${limit + 1})`,
    bindings,
  );
  return row?.n;
}

/** The events of a period, likewise, and the size of their properties if the
 * query reads any. */
export function measureExploreEvents(
  env: Env,
  siteIds: readonly string[],
  range: Range,
  limit: number,
  reads: ExploreEventReads,
): Promise<EventBudget | undefined> {
  const { sql, bindings } = exploreEventsSql(siteIds, range, reads.targets);
  return countOnce<EventBudget>(
    env,
    reads.properties
      ? `SELECT count(*) AS n, coalesce(sum(node_count),0) AS nodes,
      coalesce(sum(payload_bytes),0) AS bytes
    FROM (SELECT node_count, payload_bytes ${sql} LIMIT ${limit + 1})`
      : `SELECT count(*) AS n, 0 AS nodes, 0 AS bytes
    FROM (SELECT 1 ${sql} LIMIT ${limit + 1})`,
    bindings,
  );
}

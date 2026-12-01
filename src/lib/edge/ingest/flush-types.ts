import { createDatabaseRuntime } from "@/lib/db";
import { runWithStaticSqlTemplate } from "@/lib/edge/analytics-engine/query-registry";
import type {
  TrafficSessionEndedInput,
  TrafficVisitFinalizedInput,
} from "@/lib/edge/analytics-engine/traffic-writer";
import type {
  InvocationLogger,
  InvocationPerformanceCounter,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

import type { RealtimeSnapshotRecord } from "./normalize";
import type { BufferedVisitRow, SqlWriter } from "./types";
export interface IngestFlushContext extends SqlWriter {
  env: Pick<Env, "DB">;
  dictionaryIds: Map<string, number>;
  sitePks: Map<string, number>;
  readPersistedVisitRow(
    siteId: string,
    visitId: string,
  ): Promise<BufferedVisitRow | null>;
  insertBufferedVisitRow(row: BufferedVisitRow): void;
  hasOpenVisitsForVisitor(siteId: string, visitorId: string): boolean;
  pushRealtimeRecord(record: RealtimeSnapshotRecord): Promise<void>;
  pushDurationFinalization?(
    visitId: string,
    startedAt: number,
    durationMs: number | null,
  ): void;
  writeTrafficVisitFinalizedFact?: (input: TrafficVisitFinalizedInput) => void;
  writeTrafficSessionEndedFact?: (input: TrafficSessionEndedInput) => void;
  getVisitCleanupDueAt?: () => number | null | undefined;
  setVisitCleanupDueAt?: (dueAt: number | null) => void;
  /**
   * Owned by the DO invocation boundary.  Flush helpers only report stable
   * aggregate counters and event codes; they never emit their own logs.
   */
  observability?: Pick<
    InvocationLogger,
    "increment" | "info" | "warn" | "error"
  >;
}
/**
 * Every identity lookup returns at most one row. Use D1 all() to retain its
 * read metadata without executing an additional SQL statement or changing
 * the query's LIMIT 1 semantics.
 */
async function findSitePk(
  context: Pick<IngestFlushContext, "env" | "sitePks">,
  siteId: string,
): Promise<number | null> {
  const result = await runWithStaticSqlTemplate(
    { id: "ingest.site_identities.lookup", variant: "raw.unfiltered" },
    () =>
      createDatabaseRuntime(context.env.DB).all<{ sitePk: number }>({
        sql: "SELECT site_pk AS sitePk FROM site_identities WHERE site_id = ? LIMIT 1",
        bindings: [siteId],
        tag: "ingest.site_identities.first",
      }),
  );
  return result.results[0]?.sitePk ?? null;
}

/**
 * Resolve the durable internal site key once per DO lifetime.  The first
 * lookup keeps the common path read-only; INSERT OR IGNORE handles a site
 * whose identity was not present when migration 0039 ran, and the final
 * lookup obtains the winner if concurrent writers raced to create it.
 */
export async function resolveSitePk(
  context: Pick<IngestFlushContext, "env" | "sitePks">,
  siteId: string,
): Promise<number> {
  const cached = context.sitePks.get(siteId);
  if (cached !== undefined) return cached;

  const existingPk = Number((await findSitePk(context, siteId)) ?? 0);
  if (Number.isSafeInteger(existingPk) && existingPk > 0) {
    context.sitePks.set(siteId, existingPk);
    return existingPk;
  }

  await runWithStaticSqlTemplate(
    { id: "ingest.site_identities.insert", variant: "raw.unfiltered" },
    () =>
      createDatabaseRuntime(context.env.DB).run({
        sql: "INSERT OR IGNORE INTO site_identities (site_id) VALUES (?)",
        bindings: [siteId],
        tag: "ingest.site_identities.insert",
      }),
  );

  const sitePk = Number((await findSitePk(context, siteId)) ?? 0);
  if (!Number.isSafeInteger(sitePk) || sitePk <= 0) {
    throw new Error(`Failed to resolve site identity for ${siteId}`);
  }
  context.sitePks.set(siteId, sitePk);
  return sitePk;
}
export function recordFlushCounter(
  context: IngestFlushContext,
  counter: InvocationPerformanceCounter,
  amount = 1,
): void {
  context.observability?.increment(counter, amount);
}

import { createDatabaseRuntime } from "@/lib/db";
import {
  runWithQueryIdentity,
  runWithStaticSqlTemplate,
} from "@/lib/edge/analytics-engine/query-registry";
import { clampString } from "@/lib/edge/utils";

import { M3EventWriter, m3RecordFromWal } from "./v2/writers/event-writer";
import { FLUSHED_BUFFER_RETENTION_MS } from "./constants";
import {
  type IngestFlushContext,
  recordFlushCounter,
  resolveSitePk,
} from "./flush-types";
import type { BufferedCustomEventRow } from "./types";
interface FlushBufferFields {
  bufferRevision: number;
  flushDueAt: number | null;
  nextDueAt: number | null;
}
type BufferedCustomEventFlushRow = BufferedCustomEventRow &
  Partial<FlushBufferFields>;
const FLUSH_RETRY_DELAYS_MS = [
  60 * 1000,
  2 * 60 * 1000,
  4 * 60 * 1000,
  8 * 60 * 1000,
  15 * 60 * 1000,
] as const;
/**
 * V1 engine flush of one buffered browser event into the M3 `events` table.
 * M3 facts do not need a persisted parent Visit; the buffered row keeps the
 * pre-M3 semantics (event-time userId snapshot not persisted, sequence 0 is
 * absent, a historical "@" name stays an ordinary site event).
 */
export async function flushCustomEventRowIndividually(
  context: IngestFlushContext,
  row: BufferedCustomEventFlushRow,
): Promise<boolean> {
  try {
    const sitePk = await resolveSitePk(context, row.siteId);
    const converted = m3RecordFromWal({
      siteId: row.siteId,
      visitId: row.visitId,
      eventId: row.eventId,
      eventName: row.eventName,
      eventDataJson: row.eventDataJson,
      occurredAt: row.occurredAt,
      receivedAt: row.receivedAt,
      sequence: row.sequence,
      userId: row.userId ?? "",
      source: "browser",
      sessionId: null,
      visitorId: null,
    });
    if (!converted.ok) throw new Error(converted.error);
    const statements = new M3EventWriter().planBatch([converted.record], {
      sitePk,
    });
    await runWithQueryIdentity(
      { id: "ingest.flush.custom_events", variant: "batch" },
      () => createDatabaseRuntime(context.env.DB).batch(statements),
    );
    if (!(await hasPersistedCustomEvent(context, sitePk, row.eventId))) {
      context.observability?.warn("do.flush.custom_event_insert_not_confirmed");
      markCustomEventRowsFailed(context, [row], "insert_did_not_create_event");
      return false;
    }
    recordFlushCounter(context, "flushedCustomEvents");
    markCustomEventRowsFlushed(context, [row]);
    return true;
  } catch (error) {
    const message = clampString(
      String(error instanceof Error ? error.message : error),
      400,
    );
    void message;
    context.observability?.error("do.flush.custom_event_failed");
    markCustomEventRowsFailed(context, [row], message);
    return false;
  }
}
function markCustomEventRowsFlushed(
  context: IngestFlushContext,
  rows: BufferedCustomEventFlushRow[],
): void {
  if (rows.length === 0) return;
  const conditions = rows
    .map(() => "(event_id = ? AND buffer_revision = ?)")
    .join(" OR ");
  const bindings = rows.flatMap((row) => [row.eventId, bufferRevisionOf(row)]);
  const updated = context.sqlRun(
    `UPDATE buffered_custom_events SET dirty = 0, flush_attempts = 0, last_flush_error = NULL, flush_due_at = NULL, next_due_at = NULL WHERE ${conditions}`,
    ...bindings,
  );
  void updated;
  deleteFlushedCustomEventRows(context, rows);
}
function markCustomEventRowsFailed(
  context: IngestFlushContext,
  rows: BufferedCustomEventFlushRow[],
  errorMessage: string,
): void {
  if (rows.length === 0) return;
  const now = Date.now();
  for (const row of rows) {
    const retryAt = now + retryDelayFor(row.flushAttempts);
    const updated = context.sqlRun(
      `UPDATE buffered_custom_events SET flush_attempts = ?, last_flush_error = ?, flush_due_at = ?, next_due_at = ? WHERE event_id = ? AND buffer_revision = ? AND flush_attempts = ? AND last_flush_error IS ?`,
      row.flushAttempts + 1,
      errorMessage,
      retryAt,
      nextDueAtAfterRetry(row, retryAt),
      row.eventId,
      bufferRevisionOf(row),
      row.flushAttempts,
      row.lastFlushError ?? null,
    );
    void updated;
  }
}
function bufferRevisionOf(row: Partial<FlushBufferFields>): number {
  return row.bufferRevision ?? 0;
}
function retryDelayFor(previousAttempts: number): number {
  const attempt = Number.isFinite(previousAttempts)
    ? Math.max(0, Math.floor(previousAttempts))
    : 0;
  return (
    FLUSH_RETRY_DELAYS_MS[
      Math.min(attempt, FLUSH_RETRY_DELAYS_MS.length - 1)
    ] ?? FLUSH_RETRY_DELAYS_MS[0]
  );
}
function nextDueAtAfterRetry(
  row: Partial<FlushBufferFields>,
  retryAt: number,
): number {
  if (
    row.nextDueAt === undefined ||
    row.nextDueAt === null ||
    row.nextDueAt === row.flushDueAt
  ) {
    return retryAt;
  }
  return Math.min(row.nextDueAt, retryAt);
}
async function hasPersistedCustomEvent(
  context: IngestFlushContext,
  sitePk: number,
  eventId: string,
): Promise<boolean> {
  const result = await runWithStaticSqlTemplate(
    { id: "ingest.custom_events.confirm_persisted", variant: "raw.unfiltered" },
    () =>
      createDatabaseRuntime(context.env.DB).all<{ ok: number }>({
        sql: `
      SELECT 1 AS ok
      FROM events
      WHERE site_pk = ? AND event_id = ?
      LIMIT 1
    `,
        bindings: [sitePk, eventId],
        tag: "ingest.custom_events.confirm_persisted",
      }),
  );
  return result.results.length > 0;
}
function deleteFlushedCustomEventRows(
  context: IngestFlushContext,
  rows: BufferedCustomEventFlushRow[],
): void {
  const cutoffMs = Date.now() - FLUSHED_BUFFER_RETENTION_MS;
  const eligibleRows = rows.filter((row) => row.occurredAt < cutoffMs);
  if (eligibleRows.length === 0) return;
  const conditions = eligibleRows
    .map(() => "(event_id = ? AND buffer_revision = ?)")
    .join(" OR ");
  const bindings = eligibleRows.flatMap((row) => [
    row.eventId,
    bufferRevisionOf(row),
  ]);
  const deleted = context.sqlRun(
    `DELETE FROM buffered_custom_events WHERE ${conditions}`,
    ...bindings,
  );
  void deleted;
  void cutoffMs;
}

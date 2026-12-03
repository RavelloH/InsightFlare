import type { DatabaseStatement } from "@/lib/db";
import {
  logdoFinalizedVisitDetailBindings,
  UPDATE_LOGDO_FINALIZED_VISIT_DETAILS_SQL,
  UPSERT_LOGDO_FINALIZED_VISIT_STATE_SQL,
  type VisitBindingRow,
  visitBindings,
} from "@/lib/edge/ingest/sql";
import { toUnixSeconds } from "@/lib/edge/ingest/time";
import type { VisitState } from "@/lib/edge/ingest/v2/state";
import { prepareVisitStatements } from "@/lib/edge/ingest/visit-statement-builder";
import type { NormalizedPageview } from "@/lib/edge/types";

/** The caller supplies the Visit state at or before the immutable batch head. */
export function buildV1VisitBindingRow(input: {
  pageview: NormalizedPageview;
  visit: VisitState;
  updateReceivedAt: number;
  batchTo: number;
}): VisitBindingRow {
  const { pageview, visit, updateReceivedAt, batchTo } = input;
  if (
    pageview.visitId !== visit.pageview.visitId ||
    pageview.siteId !== visit.pageview.siteId ||
    pageview.startedAt !== visit.pageview.startedAt ||
    visit.pvSeq > visit.lastSeq ||
    visit.lastSeq > batchTo
  ) {
    throw new Error("LogDO Visit state exceeds immutable D1 batch watermark");
  }
  return {
    ...pageview,
    isEU: pageview.isEU ? 1 : 0,
    status: visit.status,
    lastActivityAt: visit.lastActivityAt,
    endedAt: visit.endedAt,
    finalizedAt: visit.finalizedAt,
    durationMs: visit.durationMs,
    durationSource: visit.durationSource,
    exitReason: visit.exitReason,
    userId: visit.userId,
    userName: visit.userName,
    perfTtfbMs: visit.perfTtfbMs,
    perfFcpMs: visit.perfFcpMs,
    perfLcpMs: visit.perfLcpMs,
    perfCls: visit.perfCls,
    perfInpMs: visit.perfInpMs,
    createdAt: toUnixSeconds(pageview.receivedAt),
    updatedAt: toUnixSeconds(updateReceivedAt),
  };
}

export function planLogDoVisit(
  row: VisitBindingRow,
  sitePk: number,
): readonly DatabaseStatement[] {
  if (row.status === "open" || row.status === "hidden_pending")
    return prepareVisitStatements(row, sitePk);
  return [
    // A hidden timeout normally finalizes at the last persisted hidden
    // activity timestamp. Do not touch the activity indexes in that case.
    // The ordinary UPSERT still handles new rows and changed timestamps.
    ...(row.durationSource === "hidden"
      ? [
          {
            sql: `UPDATE visits
            SET status=?,ended_at=?,finalized_at=?,duration_ms=?,duration_source=?,exit_reason=?,updated_at=?
            WHERE visit_id=? AND last_activity_at IS ? AND status IS NOT ?`,
            bindings: [
              row.status,
              row.endedAt,
              row.finalizedAt,
              row.durationMs,
              row.durationSource || null,
              row.exitReason || null,
              row.updatedAt,
              row.visitId,
              row.lastActivityAt,
              row.status,
            ],
            tag: "ingest.visits.update_status_only",
          },
        ]
      : []),
    {
      sql: UPSERT_LOGDO_FINALIZED_VISIT_STATE_SQL,
      bindings: visitBindings(row, sitePk),
      tag: "ingest.visits.upsert_state",
    },
    {
      sql: UPDATE_LOGDO_FINALIZED_VISIT_DETAILS_SQL,
      bindings: logdoFinalizedVisitDetailBindings(row),
      tag: "ingest.visits.update_details",
    },
  ];
}

import type { DatabaseStatement } from "@/lib/db";
import type { VisitBindingRow } from "@/lib/edge/ingest/sql";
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

export function planV1Visit(
  row: VisitBindingRow,
  sitePk: number,
): readonly DatabaseStatement[] {
  return prepareVisitStatements(row, sitePk);
}

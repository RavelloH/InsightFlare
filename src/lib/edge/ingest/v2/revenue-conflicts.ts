import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";

import type { DatabaseRuntime } from "@/lib/db";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";

import type { M3EventRecord } from "./writers/event-writer";
import { DELETED_STREAM_EPOCH } from "./stream-receipt";

const SYSTEM_IDS: readonly number[] = [
  SYSTEM_EVENT_IDS["@purchase"],
  SYSTEM_EVENT_IDS["@refund"],
];

export interface RejectedRevenueReport {
  readonly record: Pick<
    M3EventRecord,
    "systemId" | "eventDataJson" | "occurredAt"
  >;
  /** The purchase or refund it was rejected for, if it was one. */
  readonly recordedEventId: string | null;
}

/**
 * Keeps what the revenue page shows of rejected purchases and refunds. Call it
 * before quarantining them. A failure only loses this note: it must never stall
 * the stream of the site.
 */
export async function noteRevenueConflicts(
  db: DatabaseRuntime,
  sitePk: number,
  rejected: readonly RejectedRevenueReport[],
): Promise<void> {
  const statements = rejected.flatMap(({ record, recordedEventId }) => {
    if (record.systemId === null || !SYSTEM_IDS.includes(record.systemId))
      return [];
    const { orderId, refundId, currency, amountMinor } = JSON.parse(
      record.eventDataJson,
    ) as {
      orderId: string;
      refundId?: unknown;
      currency: string;
      amountMinor: number;
    };
    return [
      {
        sql: `INSERT INTO revenue_conflicts
            (site_pk, event_name_id, order_id, refund_id, currency, amount_minor, occurred_at, recorded_event_id)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS
            (SELECT 1 FROM ingest_streams WHERE site_pk = ? AND epoch = ?)
          ON CONFLICT (site_pk, order_id, event_name_id, refund_id, currency, amount_minor)
          DO UPDATE SET occurred_at = max(occurred_at, excluded.occurred_at),
            recorded_event_id = coalesce(recorded_event_id, excluded.recorded_event_id)`,
        bindings: [
          sitePk,
          record.systemId,
          orderId,
          // A purchase may carry any property of this name.
          record.systemId === SYSTEM_EVENT_IDS["@refund"]
            ? String(refundId)
            : "",
          currency,
          amountMinor,
          record.occurredAt,
          recordedEventId,
          sitePk,
          DELETED_STREAM_EPOCH,
        ],
        tag: "ingest.m3.revenue_conflict",
      },
    ];
  });
  if (!statements.length) return;
  try {
    await db.batch(statements);
  } catch {
    currentInvocationLogger()?.warn("do.logdo.revenue_conflict_not_noted", {
      conflicts: statements.length,
    });
  }
}

/** The ID of an existing fact that a rejected report can be compared with. */
export function revenueEventId(
  systemId: number,
  eventId: string,
): string | null {
  return SYSTEM_IDS.includes(systemId) ? eventId : null;
}

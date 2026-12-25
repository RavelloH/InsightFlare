import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";

import type { DatabaseRuntime } from "@/lib/db";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";

import type { M3EventRecord } from "./writers/event-writer";

const SYSTEM_IDS: readonly number[] = [
  SYSTEM_EVENT_IDS["@purchase"],
  SYSTEM_EVENT_IDS["@refund"],
];

/**
 * Keeps what the revenue page shows of rejected purchases and refunds. Call it
 * before quarantining them. A failure only loses this note: it must never stall
 * the stream of the site.
 */
export async function noteRevenueConflicts(
  db: DatabaseRuntime,
  sitePk: number,
  rejected: readonly M3EventRecord[],
): Promise<void> {
  const statements = rejected.flatMap((record) => {
    if (record.systemId === null || !SYSTEM_IDS.includes(record.systemId))
      return [];
    const { orderId, refundId, currency, amountMinor } = JSON.parse(
      record.eventDataJson,
    ) as {
      orderId: string;
      refundId?: string;
      currency: string;
      amountMinor: number;
    };
    return [
      {
        sql: `INSERT OR REPLACE INTO revenue_conflicts
            (site_pk, event_id, event_name_id, order_id, refund_id, currency, amount_minor, occurred_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        bindings: [
          sitePk,
          record.eventId,
          record.systemId,
          orderId,
          refundId ?? null,
          currency,
          amountMinor,
          record.occurredAt,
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

import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";

import type { CanonicalEventRecordDetailResult } from "@/lib/edge/analytics/contract/operation-results";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import { buildEventOrder, type EventOrder } from "@/lib/revenue/order";

import { queryD1All } from "./core";
import { queryEventRecordDetailFromD1 } from "./events-records";

/** Refunds listed one by one; the totals count all of them. */
const REFUND_LIMIT = 200;

const factsOf = (fact: "purchase" | "refund") => `FROM events
  WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
    AND event_name_id = ${SYSTEM_EVENT_IDS[`@${fact}`]}
    AND json_extract(properties_json, '$.orderId') = ?`;
const transactionSelect = (fact: "purchase" | "refund") =>
  `SELECT event_id AS eventId, '${fact}' AS fact, occurred_at AS occurredAt,
    received_at AS receivedAt, properties_json AS propertiesJson
  ${factsOf(fact)}`;

interface TransactionRow extends Record<string, unknown> {
  eventId: string;
  fact: "purchase" | "refund";
  occurredAt: number;
  receivedAt: number;
  propertiesJson: string;
}

async function queryEventOrder(
  env: Env,
  siteId: string,
  orderId: string,
  eventId: string,
): Promise<EventOrder> {
  const [purchases, refunds, refundTotals] = await Promise.all([
    queryD1All<TransactionRow>(
      env,
      `${transactionSelect("purchase")}
  LIMIT 1`,
      [siteId, orderId],
    ),
    // The opened refund, then the latest ones.
    queryD1All<TransactionRow>(
      env,
      `${transactionSelect("refund")}
  ORDER BY event_id = ? DESC, occurred_at DESC
  LIMIT ${REFUND_LIMIT}`,
      [siteId, orderId, eventId],
    ),
    queryD1All<{ currency: string; refunds: number; amountMinor: string }>(
      env,
      `SELECT json_extract(properties_json, '$.currency') AS currency,
    count(*) AS refunds,
    CAST(sum(json_extract(properties_json, '$.amountMinor')) AS TEXT) AS amountMinor
  ${factsOf("refund")}
  GROUP BY 1`,
      [siteId, orderId],
    ),
  ]);
  return buildEventOrder(
    orderId,
    [...purchases, ...refunds].map(({ propertiesJson, ...row }) => ({
      ...row,
      properties: JSON.parse(propertiesJson) as Record<string, unknown>,
    })),
    refundTotals,
  );
}

/**
 * Add the order to a confirmed purchase or refund. A refund shows the visit
 * of its purchase, because it usually has none itself.
 */
export async function withEventOrder(
  env: Env,
  siteId: string,
  detail: CanonicalEventRecordDetailResult,
): Promise<CanonicalEventRecordDetailResult> {
  if (!detail?.event.system) return detail;
  const { eventName, eventId } = detail.event;
  if (eventName !== "@purchase" && eventName !== "@refund") return detail;
  const { orderId } = detail.eventData as { orderId: string };
  const order = await queryEventOrder(env, siteId, orderId, eventId);
  const purchaseId = order.purchase?.eventId;
  const source =
    purchaseId && purchaseId !== eventId
      ? await queryEventRecordDetailFromD1(env, siteId, purchaseId)
      : null;
  return { ...detail, context: source?.context ?? detail.context, order };
}

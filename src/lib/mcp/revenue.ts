import { z } from "zod";

import { AgentValidationError } from "@/lib/agent/validation/issues";
import { revenueCurrencyShape } from "@/lib/api-v1/contract/dto/analytics";
import type { AnalyticsResult } from "@/lib/edge/analytics/contract";
import { REVENUE_DIMENSIONS } from "@/lib/revenue/report";
import type {
  projectRevenueOrders,
  RevenueResult,
} from "@/lib/revenue/results";

export interface RevenueCurrencies {
  readonly currency?: string;
  readonly convertTo?: string;
}

export const revenueOptions = {
  "revenue.summary": z.strictObject(revenueCurrencyShape),
  "revenue.timeseries": z.strictObject({
    interval: z.enum(["hour", "day", "week", "month"]).default("day"),
    ...revenueCurrencyShape,
  }),
  "revenue.breakdown": z.strictObject({
    dimension: z.enum(REVENUE_DIMENSIONS).default("channel"),
    limit: z.number().int().min(1).max(100).default(20),
    ...revenueCurrencyShape,
  }),
};

export function assertOneRevenueCurrency(
  { currency, convertTo }: RevenueCurrencies,
  path: readonly string[],
  help: { topic: string; item?: string },
) {
  if (currency !== undefined && convertTo !== undefined)
    throw new AgentValidationError(
      [
        {
          path: [...path, "convertTo"],
          reason: "conflicting_currency",
          suggestion:
            "Use currency for the orders in one currency, or convertTo to convert all orders to one.",
        },
      ],
      help,
    );
}

/**
 * The data of a query about orders, with its conversion in meta. The rates are the
 * only reason why a conversion alone can fail.
 */
export function revenueResult<Value, Data>(
  result: AnalyticsResult<Value>,
  convertTo: string | undefined,
  project: (
    value: Value,
  ) => Pick<RevenueResult<Data>, "data"> & Partial<RevenueResult<Data>>,
) {
  if (!result.ok) {
    if (
      convertTo !== undefined &&
      result.error.kind === "internal" &&
      !result.error.overloaded
    )
      throw Error("data_unavailable");
    return result;
  }
  try {
    const { data, currencyConversion } = project(result.data);
    return {
      ...result,
      data,
      meta: {
        ...result.meta,
        ...(currencyConversion && { currencyConversion }),
      },
    };
  } catch (error) {
    if (error instanceof Error && error.message === "data-unavailable")
      throw Error("data_unavailable", { cause: error });
    throw error;
  }
}

type Order = ReturnType<typeof projectRevenueOrders>["data"]["items"][number];
/** Like other records, an order has no location, address or user ID. */
export const orderRecord = (
  {
    eventId,
    orderId,
    occurredAt,
    currency,
    exponent,
    amountMinor,
    refundedMinor,
    converted,
    kind,
    link,
    channel,
    referrer,
    campaign,
    device,
    sessionId,
    visitorId,
  }: Order,
  convertTo: string | undefined,
  includeRelated: boolean,
) => ({
  eventId,
  orderId,
  occurredAt,
  currency,
  exponent,
  amountMinor,
  refundedMinor,
  ...(convertTo === undefined ? {} : { converted }),
  kind,
  link,
  channel,
  referrer,
  campaign,
  device,
  ...(includeRelated ? { sessionId, visitorId } : {}),
});

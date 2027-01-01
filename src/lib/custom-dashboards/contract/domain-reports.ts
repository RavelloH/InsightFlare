import { z } from "zod";

import {
  oneRevenueCurrency,
  revenueCurrencyShape,
} from "@/lib/api-v1/contract/dto/analytics";
import {
  attributionShape,
  hasCurrencyWithoutOrders,
} from "@/lib/api-v1/contract/dto/attribution";
import {
  checkSessionPathInput,
  sessionPathShape,
} from "@/lib/api-v1/contract/dto/session-path-options";
import { ATTRIBUTION_MODELS } from "@/lib/attribution/report";
import {
  GOAL_FILTER_DSL_VERSION,
  parseGoalFilter,
} from "@/lib/edge/analytics/contract/goal-config";
import { REVENUE_DIMENSIONS } from "@/lib/revenue/report";

import type { DataShape } from "./config";

const reportLimit = z.number().int().min(1).max(100).default(20);

const revenue = z
  .strictObject({
    kind: z.literal("revenue"),
    ...revenueCurrencyShape,
    dimension: z.enum(REVENUE_DIMENSIONS).default("channel"),
    limit: reportLimit,
  })
  .refine(...oneRevenueCurrency)
  .refine(
    ({ currency, convertTo }) =>
      currency !== undefined || convertTo !== undefined,
    {
      path: ["currency"],
      message: "Select one currency for a Revenue card",
    },
  );

const attribution = z
  .strictObject({
    kind: z.literal("attribution"),
    ...attributionShape,
    model: z.enum(ATTRIBUTION_MODELS).default(ATTRIBUTION_MODELS[0]),
    creditedValue: z.string().max(4000).optional(),
    limit: reportLimit,
  })
  .refine(...oneRevenueCurrency)
  .refine((value) => !hasCurrencyWithoutOrders(value), {
    path: ["conversion"],
    message: "Only purchase conversions have a currency",
  })
  .refine(
    ({ conversion, currency, convertTo }) =>
      conversion.kind !== "purchase" ||
      currency !== undefined ||
      convertTo !== undefined,
    {
      path: ["currency"],
      message: "Select one currency for purchase attribution",
    },
  )
  .refine(
    ({ conversion }) => {
      if (conversion.kind !== "filter") return true;
      try {
        parseGoalFilter({
          filterDslVersion: GOAL_FILTER_DSL_VERSION,
          filterDsl: conversion.expression,
        });
        return true;
      } catch {
        return false;
      }
    },
    {
      path: ["conversion", "expression"],
      message: "Use a valid single-visit or event condition",
    },
  );

const path = z
  .strictObject({
    kind: z.literal("path"),
    ...sessionPathShape,
    limit: reportLimit,
  })
  .superRefine(checkSessionPathInput);

export const canvasDomainReportSchema = z.discriminatedUnion("kind", [
  revenue,
  attribution,
  path,
]);
export type CanvasDomainReport = z.output<typeof canvasDomainReportSchema>;
export type CanvasDomainKind = CanvasDomainReport["kind"];

export const REVENUE_FIELDS = {
  "revenue.gross": "grossMinor",
  "revenue.net": "netMinor",
  "revenue.refunds": "refundsMinor",
  "revenue.orders": "orders",
  "revenue.aov": "averageOrderValueMinor",
} as const;

export const ATTRIBUTION_FIELDS = {
  "attribution.conversions": "conversions",
  "attribution.conversion-rate": "conversionRate",
  "attribution.revenue": "netMinor",
} as const;

export const PATH_FIELDS = {
  "path.sessions": "sessions",
  "path.total": "totalSessions",
  "path.started": "startedSessions",
  "path.average-steps": "averageSteps",
  "path.edges": "sessions",
} as const;

export function canvasDomainKind(
  definitionId: string,
): CanvasDomainKind | undefined {
  if (Object.hasOwn(REVENUE_FIELDS, definitionId)) return "revenue";
  if (Object.hasOwn(ATTRIBUTION_FIELDS, definitionId)) return "attribution";
  if (Object.hasOwn(PATH_FIELDS, definitionId)) return "path";
}

export function canvasDomainOperation(
  kind: CanvasDomainKind,
  shape: DataShape,
) {
  return kind === "revenue"
    ? shape === "category-series"
      ? "revenue_currency_breakdown"
      : "revenue_report"
    : kind === "attribution"
      ? "attribution_report"
      : "session_paths";
}

export function initialCanvasDomain(
  kind: CanvasDomainKind,
  definitionId: string,
) {
  return canvasDomainReportSchema.parse(
    kind === "revenue"
      ? { kind, currency: "USD" }
      : kind === "attribution"
        ? definitionId === "attribution.revenue"
          ? { kind, conversion: { kind: "purchase" }, currency: "USD" }
          : { kind, conversion: { kind: "page", path: "/" } }
        : { kind },
  );
}

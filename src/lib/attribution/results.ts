import {
  reportConversion,
  type RevenueCurrencyConversion,
} from "@/lib/revenue/results";

import type { AttributionPathReport, PathBucket } from "./paths";
import type {
  AttributionConversion,
  AttributionCounting,
  AttributionCredit,
  AttributionDimension,
  AttributionLookback,
  AttributionModel,
  AttributionReport,
  AttributionRow,
} from "./report";

/** Attribution as API v1 and MCP ask for it and return it. */

export interface AttributionRequest {
  readonly conversion:
    | Exclude<AttributionConversion, { readonly kind: "purchase" | "filter" }>
    | { readonly kind: "purchase"; readonly includeRenewals: boolean }
    | { readonly kind: "filter"; readonly expression: string };
  readonly dimension: AttributionDimension;
  readonly counting: AttributionCounting;
  readonly lookbackDays: AttributionLookback;
  readonly currency?: string;
  readonly convertTo?: string;
  readonly limit: number;
}

function conversionOf(
  conversion: AttributionRequest["conversion"],
): AttributionConversion {
  if (conversion.kind === "purchase") return { kind: conversion.kind };
  return conversion.kind === "filter"
    ? { kind: conversion.kind, filterDsl: conversion.expression }
    : conversion;
}

/** Never follows the reporting currency of the site by itself. */
export const attributionQuery = ({
  conversion,
  dimension,
  counting,
  lookbackDays,
  currency,
  convertTo,
  limit,
}: AttributionRequest) => ({
  conversion: conversionOf(conversion),
  dimension,
  counting,
  lookbackDays,
  renewals: conversion.kind === "purchase" && conversion.includeRenewals,
  currency,
  convert: convertTo ?? null,
  limit,
});

/** What happened to the currencies, for orders. */
const conversionResult = ({
  reporting,
}: Pick<AttributionReport, "reporting">): {
  readonly currencyConversion?: RevenueCurrencyConversion;
} => (reporting ? { currencyConversion: reportConversion({ reporting }) } : {});

const amounts = (
  purchases: boolean,
  {
    grossMinor,
    refundsMinor,
    netMinor,
  }: Omit<AttributionCredit, "conversions">,
) => (purchases ? { grossMinor, refundsMinor, netMinor } : {});

const currencyOf = (group: {
  readonly currency: string | null;
  readonly exponent: number | null;
}) =>
  group.currency === null
    ? {}
    : { currency: group.currency, exponent: group.exponent };

/** Only the chosen models, and amounts only for orders. */
export function projectAttributionReport(
  report: AttributionReport,
  models: readonly AttributionModel[],
) {
  const visitors = report.visitors ?? null;
  return {
    data: {
      visitors,
      groups: report.groups.map((group) => {
        const purchases = group.currency !== null;
        const credits = (row: AttributionRow) =>
          Object.fromEntries(
            models.map((model) => [
              model,
              {
                conversions: row.models[model].conversions,
                ...amounts(purchases, row.models[model]),
              },
            ]),
          );
        const size = (row: AttributionRow) =>
          row.models[models[0]!].conversions;
        const unattributed = group.items.find(({ value }) => value === null);
        return {
          ...currencyOf(group),
          conversions: group.conversions,
          convertedVisitors: group.visitors,
          conversionRate: visitors ? group.visitors / visitors : null,
          attributed: group.attributed,
          ...amounts(purchases, group),
          averageSessions: group.averageTouches,
          averageDelayMs: group.averageDelayMs,
          items: group.items
            .flatMap((row) =>
              row.value !== null &&
              models.some((model) => row.models[model].conversions)
                ? [{ value: row.value, row }]
                : [],
            )
            .sort((a, b) => size(b.row) - size(a.row))
            .map(({ value, row }) => ({ value, credits: credits(row) })),
          other: group.other && {
            values: group.other.values,
            credits: credits(group.other),
          },
          unattributed: unattributed
            ? { credits: credits(unattributed) }
            : null,
        };
      }),
    },
    ...conversionResult(report),
  };
}

export function projectAttributionPaths(report: AttributionPathReport) {
  return {
    data: {
      groups: report.groups.map((group) => {
        const result = (
          path: AttributionCredit & { readonly averageDelayMs: number | null },
        ) => ({
          conversions: path.conversions,
          ...amounts(group.currency !== null, path),
          averageDelayMs: path.averageDelayMs,
        });
        return {
          ...currencyOf(group),
          conversions: group.conversions,
          attributed: group.attributed,
          paths: group.paths.map((path) => ({
            steps: path.steps,
            earlier: path.earlier,
            ...result(path),
          })),
          other: group.other && {
            paths: group.other.paths,
            ...result(group.other),
          },
          sessions: group.sessions,
          delays: group.delays.map(({ from, to, conversions }: PathBucket) => ({
            fromMs: from,
            toMs: to,
            conversions,
          })),
        };
      }),
    },
    ...conversionResult(report),
  };
}

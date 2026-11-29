import {
  type CalculatedParams,
  calculatedParamsSchema,
  evaluateFormula,
  OPERAND_KEYS,
  type OperandKey,
  parseFormula,
} from "@/lib/custom-dashboards/calc/formula";
import type {
  Binding,
  SlotType,
} from "@/lib/custom-dashboards/contract/config";
import type {
  ScalarSeries,
  SeriesPoint,
} from "@/lib/custom-dashboards/query/traffic";
import {
  durationFormat,
  intlLocale,
  numberFormat,
} from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";

import type { CardStatus } from "./card-shell";
import { type ScalarResult, useScalarSeries } from "./scalar-data";

export function calculatedParams(
  type: SlotType | null | undefined,
): CalculatedParams | null {
  const parsed = calculatedParamsSchema.safeParse(type?.semanticParams ?? {});
  return parsed.success ? parsed.data : null;
}

/** Operand data inherits the binding's source and filter unless fixed. */
function operandBinding(
  binding: Binding,
  key: OperandKey,
  params: CalculatedParams,
): Binding | undefined {
  const operand = params.operands[key];
  if (!operand) return undefined;
  const conditions = [binding.context.filterDsl, operand.filterDsl].filter(
    (condition) => condition.trim(),
  );
  return {
    ...binding,
    id: `${binding.id}-${key}`,
    source: operand.source === "inherit" ? binding.source : operand.source,
    sourceParams: operand.goalId ? { goalId: operand.goalId } : {},
    context: {
      ...binding.context,
      filterDsl:
        conditions.length > 1
          ? conditions.map((condition) => `(${condition})`).join(" AND ")
          : (conditions[0] ?? ""),
    },
  };
}

/**
 * Calls the scalar hook once per possible operand (A–F) so hook order never
 * changes; unused operands stay disabled. Results combine per value, per
 * reference and per shared time bucket; any failed or missing operand makes
 * the result fail or stay empty instead of producing a misleading number.
 */
export function useCalculatedSeries(
  binding: Binding | undefined,
  type: SlotType | null | undefined,
  options: { readonly withSeries: boolean; readonly withReference: boolean },
): ScalarResult {
  const params = calculatedParams(type);
  const formula = params ? parseFormula(params.formula) : null;
  const results = OPERAND_KEYS.map((key) => {
    const operand = params?.operands[key];
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return useScalarSeries(
      binding && params ? operandBinding(binding, key, params) : undefined,
      operand
        ? {
            definitionId: operand.definitionId,
            shape: "scalar",
            semanticParams: operand.semanticParams,
          }
        : undefined,
      options,
    );
  });
  if (!binding || !params || !formula?.ok)
    return { status: "error", series: null };
  const used = formula.operands.map(
    (key) => [key, results[OPERAND_KEYS.indexOf(key)] as ScalarResult] as const,
  );
  const statuses = used.map(([, result]) => result.status);
  const status: CardStatus = statuses.includes("unsupported")
    ? "unsupported"
    : statuses.includes("filter-unsupported")
      ? "filter-unsupported"
      : statuses.includes("error")
        ? "error"
        : statuses.includes("realtime-limited")
          ? "realtime-limited"
          : statuses.includes("loading")
            ? "loading"
            : "ready";
  if (status !== "ready") return { status, series: null };
  const pick = (read: (series: ScalarSeries) => number | null) =>
    Object.fromEntries(
      used.map(([key, result]) => [
        key,
        result.series ? read(result.series) : null,
      ]),
    );
  const value = evaluateFormula(
    formula.node,
    pick((series) => series.value),
  );
  const reference = evaluateFormula(
    formula.node,
    pick((series) => series.reference),
  );
  // Only buckets every operand reports are combined; the header comparison
  // series combines the operands' comparison points the same way.
  const combine = (read: (series: ScalarSeries) => readonly SeriesPoint[]) => {
    const buckets = new Map<number, Partial<Record<OperandKey, number>>>();
    for (const [key, result] of used)
      for (const point of result.series ? read(result.series) : []) {
        const row = buckets.get(point.timestampMs) ?? {};
        row[key] = point.value;
        buckets.set(point.timestampMs, row);
      }
    return [...buckets.entries()]
      .filter(([, row]) => used.every(([key]) => row[key] !== undefined))
      .sort(([a], [b]) => a - b)
      .flatMap(([timestampMs, row]) => {
        const result = evaluateFormula(formula.node, row);
        return result === null ? [] : [{ timestampMs, value: result }];
      });
  };
  const points = combine((series) => series.points);
  const comparisonPoints = used.every(
    ([, result]) => result.series?.comparisonPoints !== undefined,
  )
    ? combine((series) => series.comparisonPoints ?? [])
    : undefined;
  const series: ScalarSeries = {
    value,
    reference,
    points,
    ...(comparisonPoints ? { comparisonPoints } : {}),
  };
  return { status: value === null ? "empty" : "ready", series };
}

export function formatCalculated(
  locale: Locale,
  params: CalculatedParams | null,
  value: number,
): string {
  const decimals = params?.format.decimals ?? 1;
  switch (params?.format.kind) {
    case "percent":
      return new Intl.NumberFormat(intlLocale(locale), {
        style: "percent",
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      }).format(value);
    case "duration":
      return durationFormat(locale, value);
    case "decimal":
      return new Intl.NumberFormat(intlLocale(locale), {
        maximumFractionDigits: decimals,
      }).format(value);
    default:
      return numberFormat(locale, Math.round(value));
  }
}

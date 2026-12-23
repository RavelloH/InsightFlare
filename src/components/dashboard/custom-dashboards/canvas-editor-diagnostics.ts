import type { TypedDataset } from "@/lib/analytics/dataset";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type {
  CanvasPreset,
  PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { type BindableField, missingRoles } from "./canvas-editor-model";

export type HintCopy = AppMessages["customDashboards"]["canvas"]["hints"];

export type HintAction =
  | { readonly kind: "example"; readonly label: string }
  | {
      readonly kind: "chart";
      readonly preset: PresetId;
      readonly label: string;
    }
  | { readonly kind: "size"; readonly size: CardSize; readonly label: string };

/** One thing the editor tells about the preview: why it is empty or off. */
export interface Hint {
  readonly id: string;
  readonly tone: "error" | "warning" | "info";
  readonly title: string;
  readonly detail?: string;
  readonly action?: HintAction;
}

/** What the preview's last read returned, as far as the hints care. */
export interface DiagnosticRead {
  readonly status: "ok" | "partial" | "unavailable" | "not_applicable";
  readonly queries: readonly (
    | { readonly status: "ok" | "partial"; readonly queryId: string }
    | {
        readonly status: "error";
        readonly queryId: string;
        readonly code: string;
      }
  )[];
  readonly datasets: readonly TypedDataset[];
}

export interface VisualProblem {
  readonly code: string;
  readonly where?: string;
  readonly what: string;
  readonly detail?: string;
}

export interface DiagnosticLabels {
  readonly chart: (id: PresetId) => string;
  readonly size: (size: CardSize) => string;
  readonly role: (role: string) => string;
  readonly query: (queryId: string) => string;
  readonly useExample: string;
}

export interface DiagnosticInput {
  readonly card: DashboardCardV2;
  readonly preset: CanvasPreset | undefined;
  readonly read: DiagnosticRead | undefined;
  readonly readFailed: boolean;
  /** The card was edited after the data on screen was read. */
  readonly pending: boolean;
  /** The form does not validate yet, so the preview shows an older version. */
  readonly stale: boolean;
  readonly visual: readonly VisualProblem[];
  readonly fields: readonly BindableField[];
  readonly size: CardSize;
  readonly allowedSizes: readonly CardSize[];
  readonly recommended: readonly PresetId[];
  readonly hasExample: boolean;
  readonly copy: HintCopy;
  readonly labels: DiagnosticLabels;
}

const SINGLE_VALUE = new Set([
  "metric",
  "metric-list",
  "gauge",
  "bullet",
  "progress",
]);
const RANK = { error: 0, warning: 1, info: 2 } as const;

/**
 * Why a measure's parts do not add up to its whole: ratios and averages never
 * do, counts of distinct people overlap between groups, and an amount may mix
 * currencies.
 */
function nonAdditiveReason(column: {
  readonly aggregation?: string | null;
  readonly unit?: string | null;
}): "ratio" | "distinct" | "money" {
  if (column.unit === "minor-unit") return "money";
  const aggregation = column.aggregation ?? "";
  return /^(?:result:)?(?:avg|mean|min|max|median|percentile|variance|stddev|range|iqr|first|last|weighted_avg)/.test(
    aggregation,
  ) || /Rate$|^avg|PerSession$/.test(aggregation)
    ? "ratio"
    : "distinct";
}

/** Plain words for the codes a failed query reports. */
export function queryFailureReason(code: string, copy: HintCopy): string {
  if (/range|time_zone/.test(code)) return copy.reasonRange;
  if (code === "invalid_filter") return copy.reasonFilter;
  if (code === "scope_narrower_than_rows") return copy.reasonScope;
  if (/explore/.test(code)) return copy.reasonExplore;
  if (/budget/.test(code)) return copy.reasonBudget;
  return formatI18nTemplate(copy.reasonOther, { code });
}

/**
 * Why the preview is not showing the chart the form describes, in order of
 * how much it matters: failures first, then things that make the chart
 * misleading, then notes. Empty when the chart is simply fine.
 */
export function diagnoseEditor(input: DiagnosticInput): Hint[] {
  const { copy, labels, preset, card } = input;
  const hints: Hint[] = [];
  const add = (hint: Hint) => hints.push(hint);
  const text = preset?.id === "text";
  if (text) {
    if (
      card.visualization.mode === "preset" &&
      !card.visualization.options.text?.trim()
    )
      add({
        id: "text-empty",
        tone: "info",
        title: copy.textEmpty,
        detail: copy.textEmptyDetail,
      });
    return hints;
  }
  if (!card.queries.length) {
    add({
      id: "no-query",
      tone: "info",
      title: copy.noQuery,
      detail: copy.noQueryDetail,
    });
    return hints;
  }
  if (input.stale)
    add({
      id: "stale",
      tone: "warning",
      title: copy.stale,
      detail: copy.staleDetail,
    });
  const teamFiltered = card.queries.some(
    (query) =>
      query.source.type === "team" &&
      (query.context.filterDsl || query.context.filterMode === "independent"),
  );
  if (teamFiltered)
    add({
      id: "team-filter",
      tone: "warning",
      title: copy.teamFilter,
      detail: copy.teamFilterDetail,
    });
  if (input.readFailed) {
    add({
      id: "read-failed",
      tone: "error",
      title: copy.readFailed,
      detail: copy.readFailedDetail,
    });
    return sorted(hints);
  }
  const read = input.read;
  // Wait for a read of the data the form holds before judging it.
  if (!read || input.pending) return sorted(hints);

  if (read.status === "unavailable")
    add({
      id: "unavailable",
      tone: "error",
      title: copy.unavailable,
      detail: copy.unavailableDetail,
    });
  for (const query of read.queries)
    if (query.status === "error")
      add({
        id: `query-${query.queryId}`,
        tone: "error",
        title: formatI18nTemplate(copy.queryFailed, {
          name: labels.query(query.queryId),
        }),
        detail: queryFailureReason(query.code, copy),
      });

  const datasets = read.datasets;
  const failed = read.queries.some(({ status }) => status === "error");
  if (
    !failed &&
    read.status !== "unavailable" &&
    datasets.length &&
    datasets.every(({ rows }) => !rows.length)
  )
    add({
      id: "empty",
      tone: "warning",
      title: copy.emptyData,
      detail: card.queries.some((query) => query.context.filterDsl)
        ? copy.emptyDataFiltered
        : copy.emptyDataDetail,
    });
  if (datasets.some(({ metadata }) => metadata.completeness === "partial"))
    add({
      id: "partial",
      tone: "warning",
      title: copy.partialData,
      detail: copy.partialDataDetail,
    });
  if (datasets.some(({ metadata }) => metadata.precision === "approximate"))
    add({
      id: "approximate",
      tone: "info",
      title: copy.approximate,
      detail: copy.approximateDetail,
    });

  const needsData =
    (preset?.id === "funnel" &&
      !datasets.some(({ kind }) => kind === "funnel")) ||
    (preset?.id === "retention" &&
      !datasets.some(({ kind }) => kind === "cohort"));
  const missing =
    preset && !needsData ? missingRoles(preset, input.fields) : [];
  if (preset && missing.length && datasets.length) {
    const alternative = input.recommended.find((id) => id !== preset.id);
    add({
      id: "missing-fields",
      tone: "warning",
      title: copy.missingFields,
      detail: formatI18nTemplate(copy.missingFieldsDetail, {
        roles: missing
          .map((role) => labels.role(role))
          .join(copy.listSeparator),
      }),
      action: input.hasExample
        ? { kind: "example", label: labels.useExample }
        : alternative
          ? {
              kind: "chart",
              preset: alternative,
              label: formatI18nTemplate(copy.switchTo, {
                chart: labels.chart(alternative),
              }),
            }
          : undefined,
    });
  }

  for (const problem of input.visual) {
    if (problem.code === "SIZE_NOT_SUPPORTED") {
      const size = input.allowedSizes[0];
      add({
        id: "size",
        tone: "error",
        title: copy.sizeNotSupported,
        detail: formatI18nTemplate(copy.sizeNotSupportedDetail, {
          sizes: input.allowedSizes
            .map((item) => labels.size(item))
            .join(copy.listSeparator),
        }),
        action: size
          ? {
              kind: "size",
              size,
              label: formatI18nTemplate(copy.useSize, {
                size: labels.size(size),
              }),
            }
          : undefined,
      });
      continue;
    }
    // A missing place is already explained by the missing fields above, or by
    // the kind of data the chart needs.
    if (problem.code === "ROLE_REQUIRED" && (missing.length || needsData))
      continue;
    add({
      id: `visual-${hints.length}`,
      tone: "error",
      title: [problem.where, problem.what].filter(Boolean).join(copy.colon),
    });
  }

  if (preset?.id === "waterfall" && card.visualization.mode === "preset") {
    const names = (card.visualization.bindings.delta ?? []).flatMap((ref) => {
      const column = input.fields.find(
        (field) =>
          field.datasetId === ref.datasetId && field.column.id === ref.fieldId,
      )?.column;
      return column &&
        (nonAdditiveReason(column) === "ratio" ||
          column.unit === "ratio" ||
          column.unit === "percent") &&
        column.additivity !== "additive"
        ? [column.label]
        : [];
    });
    if (names.length)
      add({
        id: "waterfall-ratio",
        tone: "warning",
        title: copy.nonAdditiveRatio,
        detail: formatI18nTemplate(copy.waterfallRatioDetail, {
          fields: names.join(copy.listSeparator),
        }),
      });
  }

  if (
    preset?.requiresAdditivePartition &&
    card.visualization.mode === "preset"
  ) {
    const bound = Object.entries(card.visualization.bindings).flatMap(
      ([role, refs]) => (preset.roles[role]?.kind === "numeric" ? refs : []),
    );
    const reasons = new Map<"ratio" | "distinct" | "money", Set<string>>();
    for (const ref of bound) {
      const column = input.fields.find(
        (field) =>
          field.datasetId === ref.datasetId && field.column.id === ref.fieldId,
      )?.column;
      if (!column?.additivity || column.additivity === "additive") continue;
      const reason = nonAdditiveReason(column);
      reasons.set(reason, (reasons.get(reason) ?? new Set()).add(column.label));
    }
    for (const [reason, names] of reasons) {
      const fields = [...names].join(copy.listSeparator);
      add(
        reason === "ratio"
          ? {
              id: "non-additive-ratio",
              tone: "warning",
              title: copy.nonAdditiveRatio,
              detail: formatI18nTemplate(copy.nonAdditiveRatioDetail, {
                fields,
              }),
            }
          : reason === "money"
            ? {
                id: "non-additive-money",
                tone: "info",
                title: copy.nonAdditiveMoney,
                detail: formatI18nTemplate(copy.nonAdditiveMoneyDetail, {
                  fields,
                }),
              }
            : {
                id: "non-additive-distinct",
                tone: "info",
                title: copy.nonAdditiveDistinct,
                detail: formatI18nTemplate(copy.nonAdditiveDistinctDetail, {
                  fields,
                }),
              },
      );
    }
  }
  // Only the data the chart reads matters; earlier steps may well be grouped.
  const boundIds = new Set(
    card.visualization.mode === "preset"
      ? Object.values(card.visualization.bindings).flatMap((refs) =>
          refs.map(({ datasetId }) => datasetId),
        )
      : [],
  );
  if (
    preset &&
    SINGLE_VALUE.has(preset.id) &&
    datasets.some(
      (set) =>
        set.kind === "table" &&
        set.rows.length > 1 &&
        (!boundIds.size || boundIds.has(set.id)),
    )
  )
    add({
      id: "single-value",
      tone: "info",
      title: copy.singleValue,
      detail: copy.singleValueDetail,
    });
  if (
    preset?.id === "funnel" &&
    !datasets.some(({ kind }) => kind === "funnel")
  )
    add({
      id: "needs-funnel",
      tone: "warning",
      title: copy.needsFunnel,
      detail: copy.needsFunnelDetail,
    });
  if (
    preset?.id === "retention" &&
    !datasets.some(({ kind }) => kind === "cohort")
  )
    add({
      id: "needs-cohort",
      tone: "warning",
      title: copy.needsCohort,
      detail: copy.needsCohortDetail,
    });
  return sorted(hints);
}

function sorted(hints: Hint[]): Hint[] {
  return hints
    .map((hint, index) => ({ hint, index }))
    .sort((a, b) => RANK[a.hint.tone] - RANK[b.hint.tone] || a.index - b.index)
    .map(({ hint }) => hint);
}

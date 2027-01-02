import type { MetricSummaryItem } from "@insightflare/ui/metric-summary-grid";
import { RiGroupLine, RiPercentLine } from "@remixicon/react";

import { numberFormat, percentFormat } from "../charts/chart-format";
import {
  retentionKeyPeriods,
  retentionLastObservedPeriod,
} from "./retention-chart-model";
import {
  formatRetentionChange,
  retentionAverageAt,
  retentionComparisonChange,
  type RetentionLabels,
  retentionPeriodLabel,
  type RetentionViewModel,
} from "./retention-model";

export function createRetentionMetricItems({
  locale,
  labels,
  viewModel,
  comparisonViewModel,
  comparisonLabel,
  granularity,
  loading = false,
}: {
  locale: string;
  labels: RetentionLabels;
  viewModel: RetentionViewModel;
  comparisonViewModel?: RetentionViewModel | null;
  comparisonLabel: string;
  granularity: string;
  loading?: boolean;
}): MetricSummaryItem[] {
  const item = (
    id: string,
    icon: MetricSummaryItem["icon"],
    label: string,
    format: (value: number) => string,
    detail: string,
    current: number | null,
    previous: number | null | undefined,
  ): MetricSummaryItem => {
    const change =
      previous === undefined
        ? null
        : retentionComparisonChange(current, previous);
    return {
      id,
      icon,
      label,
      value: current === null ? "--" : format(current),
      detail:
        previous === undefined
          ? detail
          : `${comparisonLabel}: ${previous === null ? "--" : format(previous)}`,
      change:
        change === null
          ? undefined
          : {
              value: formatRetentionChange(change) ?? "",
              direction: change >= 0 ? "up" : "down",
              tone: change >= 0 ? "positive" : "negative",
            },
      loading,
    };
  };

  return [
    item(
      "visitors",
      <RiGroupLine />,
      labels.visitorsMetric,
      (value) => numberFormat(locale, value),
      `${numberFormat(locale, viewModel.summary.cohortCount)} ${labels.cohortsMetric}`,
      viewModel.summary.totalVisitors,
      comparisonViewModel?.summary.totalVisitors,
    ),
    ...retentionKeyPeriods(
      granularity,
      retentionLastObservedPeriod(viewModel),
    ).map((period) => {
      const average = retentionAverageAt(viewModel, period);
      return item(
        `period-${period}`,
        <RiPercentLine />,
        retentionPeriodLabel(labels, period),
        (value) => percentFormat(locale, value),
        average.rate === null
          ? labels.notReached
          : `${numberFormat(locale, average.base)} ${labels.eligibleVisitors}`,
        average.rate,
        comparisonViewModel
          ? retentionAverageAt(comparisonViewModel, period).rate
          : undefined,
      );
    }),
  ];
}

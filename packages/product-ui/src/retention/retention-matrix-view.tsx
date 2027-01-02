import { type KeyboardEvent, memo, type ReactNode, useMemo } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { OverlayScrollbar } from "@insightflare/ui/overlay-scrollbar";
import { Skeleton } from "@insightflare/ui/skeleton";
import { type RemixiconComponentType, RiRepeat2Line } from "@remixicon/react";

import {
  AnalyticsTooltipProvider,
  AnalyticsTooltipTarget,
} from "../analytics-tooltip";
import { type ChartAnnotation } from "../annotations/annotation-layout";
import {
  annotationAccessibleLabel,
  AnnotationTooltip,
} from "../annotations/annotation-tooltip";
import { useAnnotationTimeFormatter } from "../annotations/use-annotation-layer";
import { numberFormat, percentFormat } from "../charts/chart-format";
import { startOfZonedInterval } from "../charts/time-zone";
import type { ChartTimeWindow } from "../charts/types";
import { cn } from "../utils/cn";
import type { RetentionValueMode } from "./retention-chart-model";
import {
  retentionAverageAt,
  retentionCellAt,
  retentionCellStyle,
  type RetentionCellView,
  type RetentionCohortView,
  type RetentionComparisonViewModel,
  type RetentionLabels,
  type RetentionLoadingShape,
  retentionPeriodLabel,
  type RetentionViewModel,
} from "./retention-model";

interface DetailsTooltipItem {
  readonly label: string;
  readonly value: ReactNode;
}

function DetailsTooltipTarget({
  children,
  className,
  locale,
  request,
}: {
  children: ReactNode;
  className?: string;
  locale: string;
  request: { key: string; items: readonly DetailsTooltipItem[] };
}) {
  return (
    <AnalyticsTooltipTarget
      className={className}
      contentKey={`details:${locale}:${request.key}`}
      content={
        <div className="grid w-max grid-cols-[max-content_max-content] items-center gap-x-2 gap-y-1.5 whitespace-nowrap">
          {request.items.map((item) => (
            <div key={item.label} className="contents">
              <span className="text-xs leading-5 text-background/70">
                {item.label}
              </span>
              <div className="inline-flex min-w-0 items-center gap-1 leading-5">
                <span>{item.value}</span>
              </div>
            </div>
          ))}
        </div>
      }
    >
      {children}
    </AnalyticsTooltipTarget>
  );
}
/** An unfinished period: faded, with a dashed edge. */
const PARTIAL_CELL = "border border-dashed border-foreground/40 opacity-60";
const RETENTION_TABLE_COLUMNS =
  "[--retention-cohort-width:6rem] [--retention-size-width:4rem] [--retention-period-width:4.5rem]";
const RETENTION_COHORT_COLUMN =
  "w-[var(--retention-cohort-width)] min-w-[var(--retention-cohort-width)] max-w-[var(--retention-cohort-width)]";
const RETENTION_SIZE_COLUMN =
  "w-[var(--retention-size-width)] min-w-[var(--retention-size-width)] max-w-[var(--retention-size-width)]";
const RETENTION_PERIOD_COLUMN =
  "w-[var(--retention-period-width)] min-w-[var(--retention-period-width)] max-w-[var(--retention-period-width)]";
export const RetentionStateCard = memo(function RetentionStateCard({
  title,
  subtitle,
  icon: Icon,
}: {
  title: string;
  subtitle: string;
  icon: RemixiconComponentType;
}) {
  return (
    <Card>
      <CardContent className="flex min-h-48 flex-col items-center justify-center gap-3 text-center">
        <span className="inline-flex size-10 items-center justify-center border bg-muted/50 text-muted-foreground">
          <Icon className="size-5" />
        </span>
        <div className="space-y-1">
          <p className="font-medium">{title}</p>
          <p className="max-w-md text-muted-foreground">{subtitle}</p>
        </div>
      </CardContent>
    </Card>
  );
});
const RetentionLoading = memo(function RetentionLoading({
  shape,
}: {
  shape: RetentionLoadingShape;
}) {
  const rows = Array.from({ length: shape.rows }, (_, index) => index);
  const columns = Array.from({ length: shape.columns }, (_, index) => index);

  return (
    <OverlayScrollbar className="pb-1" aria-hidden="true">
      <table
        className={cn(
          RETENTION_TABLE_COLUMNS,
          "w-max min-w-full table-fixed border-separate border-spacing-0 text-left text-xs",
        )}
      >
        <colgroup>
          <col className={RETENTION_COHORT_COLUMN} />
          <col className={RETENTION_SIZE_COLUMN} />
          {columns.map((index) => (
            <col key={index} className={RETENTION_PERIOD_COLUMN} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th
              className={cn(
                RETENTION_COHORT_COLUMN,
                "sticky left-0 z-40 border-b bg-card py-2 pr-2 pl-3",
              )}
            >
              <Skeleton className="h-3 w-16" />
            </th>
            <th
              className={cn(
                RETENTION_SIZE_COLUMN,
                "sticky left-[var(--retention-cohort-width)] z-40 border-r border-b bg-card px-2 py-2",
              )}
            >
              <Skeleton className="ml-auto h-3 w-8" />
            </th>
            {columns.map((index) => (
              <th
                key={index}
                className={cn(RETENTION_PERIOD_COLUMN, "border-b px-1 py-2")}
              >
                <Skeleton className="mx-auto h-3 w-10" />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((rowIndex) => (
            <tr key={rowIndex}>
              <th
                className={cn(
                  RETENTION_COHORT_COLUMN,
                  "sticky left-0 z-30 border-b bg-card py-2 pr-2 pl-3",
                )}
              >
                <Skeleton className="h-4 w-14" />
              </th>
              <td
                className={cn(
                  RETENTION_SIZE_COLUMN,
                  "sticky left-[var(--retention-cohort-width)] z-30 border-r border-b bg-card px-2 py-2",
                )}
              >
                <Skeleton className="ml-auto h-4 w-9" />
              </td>
              {columns.map((cellIndex) => (
                <td
                  key={`${rowIndex}-${cellIndex}`}
                  className={cn(
                    RETENTION_PERIOD_COLUMN,
                    "border-r border-b p-1 align-middle",
                  )}
                >
                  <Skeleton className="h-8 w-full" />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th
              className={cn(
                RETENTION_COHORT_COLUMN,
                "sticky left-0 z-30 border-t bg-card py-2 pr-2 pl-3",
              )}
            >
              <Skeleton className="h-4 w-16" />
            </th>
            <td
              className={cn(
                RETENTION_SIZE_COLUMN,
                "sticky left-[var(--retention-cohort-width)] z-30 border-r border-t bg-card px-2 py-2",
              )}
            >
              <Skeleton className="ml-auto h-4 w-9" />
            </td>
            {columns.map((index) => (
              <td
                key={index}
                className={cn(
                  RETENTION_PERIOD_COLUMN,
                  "border-t border-r p-1 align-middle",
                )}
              >
                <Skeleton className="h-8 w-full" />
              </td>
            ))}
          </tr>
        </tfoot>
      </table>
    </OverlayScrollbar>
  );
});
const RetentionCell = memo(function RetentionCell({
  locale,
  labels,
  cohort,
  cell,
  valueMode,
  onSelect,
}: {
  locale: string;
  labels: RetentionLabels;
  cohort: RetentionCohortView;
  cell: RetentionCellView;
  valueMode: RetentionValueMode;
  onSelect?: (bucket: number, index: number) => void;
}) {
  const tooltipItems = cell.available
    ? [
        { label: labels.cohortDate, value: cohort.label },
        {
          label: labels.sizeDetail,
          value: numberFormat(locale, cell.base ?? cohort.size),
        },
        {
          label: labels.visitorsDetail,
          value: numberFormat(locale, cell.visitors),
        },
        {
          label: labels.rateDetail,
          value: percentFormat(locale, cell.rate),
        },
        ...(cell.partial && labels.partialPeriod
          ? [{ label: labels.partialPeriod, value: "" }]
          : []),
      ]
    : [{ label: labels.unavailableCell, value: "" }];
  const tooltip = cell.available
    ? tooltipItems.map((item) => `${item.label}: ${item.value}`).join("\n")
    : labels.unavailableCell;

  return (
    <td
      className={cn(
        RETENTION_PERIOD_COLUMN,
        "border-b border-r p-1 align-middle",
      )}
    >
      <DetailsTooltipTarget
        className="block"
        locale={locale}
        request={{
          key: `retention-cell:${cohort.bucket}:${cell.index}:${cell.available}`,
          items: tooltipItems,
        }}
      >
        {cell.available ? (
          <button
            type="button"
            className={cn(
              "flex h-8 w-full items-center justify-center font-mono text-[11px] tabular-nums outline-none ring-0 transition-transform hover:scale-[1.035] focus-visible:ring-2 focus-visible:ring-ring/70",
              cell.partial && PARTIAL_CELL,
              onSelect && "cursor-pointer",
            )}
            data-retention-partial={cell.partial || undefined}
            style={retentionCellStyle(cell.rate, cell.available)}
            aria-label={tooltip}
            onClick={
              onSelect ? () => onSelect(cohort.bucket, cell.index) : undefined
            }
          >
            {valueMode === "count"
              ? numberFormat(locale, cell.visitors)
              : percentFormat(locale, cell.rate)}
          </button>
        ) : (
          <div
            className="h-8 w-full border border-dashed border-border/70 bg-muted/20"
            aria-label={tooltip}
          />
        )}
      </DetailsTooltipTarget>
    </td>
  );
});
const RetentionComparisonCell = memo(function RetentionComparisonCell({
  locale,
  labels,
  current,
  comparison,
  currentCell,
  comparisonCell,
  currentTooltipDetail,
  comparisonTooltipDetail,
  comparisonLabel,
  tooltipKey,
  valueMode,
}: {
  locale: string;
  labels: RetentionLabels;
  current: RetentionCohortView | null;
  comparison: RetentionCohortView | null;
  currentCell: RetentionCellView;
  comparisonCell: RetentionCellView;
  currentTooltipDetail?: string;
  comparisonTooltipDetail?: string;
  comparisonLabel: string;
  tooltipKey: string;
  valueMode: RetentionValueMode;
}) {
  const currentLabel = labels.compareCurrentPeriod;
  const currentTooltipValue = currentCell.available
    ? (currentTooltipDetail ??
      `${labels.cohortDate}: ${current?.label ?? "--"} · ${labels.sizeDetail}: ${numberFormat(locale, current?.size ?? 0)} · ${labels.visitorsDetail}: ${numberFormat(locale, currentCell.visitors)} · ${labels.rateDetail}: ${percentFormat(locale, currentCell.rate)}`)
    : labels.unavailableCell;
  const comparisonTooltipValue = comparisonCell.available
    ? (comparisonTooltipDetail ??
      `${labels.cohortDate}: ${comparison?.label ?? "--"} · ${labels.sizeDetail}: ${numberFormat(locale, comparison?.size ?? 0)} · ${labels.visitorsDetail}: ${numberFormat(locale, comparisonCell.visitors)} · ${labels.rateDetail}: ${percentFormat(locale, comparisonCell.rate)}`)
    : labels.unavailableCell;
  const tooltipItems = [
    { label: currentLabel, value: currentTooltipValue },
    {
      label: comparisonLabel,
      value: comparisonTooltipValue,
    },
    ...((currentCell.partial || comparisonCell.partial) && labels.partialPeriod
      ? [{ label: labels.partialPeriod, value: "" }]
      : []),
  ];
  const tooltip = tooltipItems
    .map((item) => `${item.label}: ${item.value}`)
    .join("\n");

  const renderBand = (
    cell: RetentionCellView,
    colorVariable: string,
    key: string,
  ) =>
    cell.available ? (
      <button
        key={key}
        type="button"
        className={cn(
          "flex h-full min-h-0 w-full flex-1 items-center justify-center font-mono text-[10px] tabular-nums outline-none ring-0 focus-visible:ring-2 focus-visible:ring-ring/70",
          cell.partial && PARTIAL_CELL,
        )}
        data-retention-partial={cell.partial || undefined}
        style={retentionCellStyle(cell.rate, true, colorVariable)}
        aria-label={`${key === "current" ? currentLabel : comparisonLabel}: ${percentFormat(locale, cell.rate)}`}
      >
        {valueMode === "count"
          ? numberFormat(locale, cell.visitors)
          : percentFormat(locale, cell.rate)}
      </button>
    ) : (
      <div
        key={key}
        className="h-full min-h-0 w-full flex-1 border border-dashed border-border/70 bg-muted/20"
        aria-label={labels.unavailableCell}
      />
    );

  return (
    <td
      className={cn(
        RETENTION_PERIOD_COLUMN,
        "relative border-b border-r p-0 align-middle",
      )}
    >
      <div className="absolute inset-1">
        <DetailsTooltipTarget
          className="block h-full"
          locale={locale}
          request={{
            key: tooltipKey,
            items: tooltipItems,
          }}
        >
          <div
            className="flex h-full flex-col gap-px transition-transform hover:scale-[1.035]"
            aria-label={tooltip}
          >
            {renderBand(currentCell, "var(--color-chart-4)", "current")}
            {renderBand(
              comparisonCell,
              "var(--color-chart-secondary-4)",
              "comparison",
            )}
          </div>
        </DetailsTooltipTarget>
      </div>
    </td>
  );
});
export interface RetentionMatrixProps {
  readonly annotations?: readonly ChartAnnotation[];
  readonly annotationWindow?: Pick<
    ChartTimeWindow,
    "from" | "to" | "interval" | "timeZone"
  >;
  readonly locale: string;
  readonly labels: RetentionLabels;
  readonly viewModel: RetentionViewModel;
  readonly comparisonViewModel?: RetentionComparisonViewModel | null;
  readonly comparisonLabel?: string;
  readonly loading?: boolean;
  readonly loadingShape: RetentionLoadingShape;
  /**
   * Renders only the matrix, for hosts that already draw the card frame and
   * title (e.g. custom dashboard cards). The analysis page is unchanged.
   */
  readonly embedded?: boolean;
  /** Controls at the end of the card header. */
  readonly actions?: ReactNode;
  readonly valueMode?: RetentionValueMode;
  readonly selectedPeriod?: number | null;
  /** Makes period headers selectable. */
  readonly onSelectPeriod?: (index: number) => void;
  readonly selectedCohorts?: readonly number[];
  /** Makes cohort rows selectable. */
  readonly onToggleCohort?: (bucket: number) => void;
  /** Makes the cells of single cohorts selectable, outside comparisons. */
  readonly onSelectCell?: (bucket: number, index: number) => void;
}
export const RetentionMatrix = memo(function RetentionMatrix({
  locale,
  labels,
  viewModel,
  comparisonViewModel,
  comparisonLabel,
  loading = false,
  loadingShape,
  embedded = false,
  annotations,
  annotationWindow,
  actions,
  valueMode = "rate",
  selectedPeriod = null,
  onSelectPeriod,
  selectedCohorts,
  onToggleCohort,
  onSelectCell,
}: RetentionMatrixProps) {
  const columns = comparisonViewModel?.columns ?? viewModel.columns;
  const hasComparison = Boolean(comparisonViewModel);
  const annotationGroups = useMemo(() => {
    const groups = new Map<number, ChartAnnotation[]>();
    if (!hasComparison && !loading && annotationWindow && annotations?.length) {
      for (const row of annotations) {
        if (
          row.occurredAt < annotationWindow.from ||
          row.occurredAt >= annotationWindow.to
        )
          continue;
        const bucket = startOfZonedInterval(
          row.occurredAt,
          annotationWindow.interval,
          annotationWindow.timeZone,
        );
        const items = groups.get(bucket);
        if (items) items.push(row);
        else groups.set(bucket, [row]);
      }
    }
    return groups;
  }, [annotations, annotationWindow, hasComparison, loading]);
  const formatAnnotationTime = useAnnotationTimeFormatter(
    annotationGroups.size > 0,
    locale,
    annotationWindow?.timeZone ?? "UTC",
  );
  const resolvedComparisonLabel = comparisonLabel ?? "Comparison";
  const renderPairValue = (
    currentValue: number | null,
    comparisonValue: number | null,
  ) => (
    <div className="grid h-8 grid-rows-2 items-center text-right font-mono tabular-nums">
      <span className="truncate">
        {currentValue === null ? "--" : numberFormat(locale, currentValue)}
      </span>
      <span className="truncate text-muted-foreground">
        {comparisonValue === null
          ? "--"
          : numberFormat(locale, comparisonValue)}
      </span>
    </div>
  );

  const body = (
    <AutoTransition
      transitionKey={loading ? "loading" : "ready"}
      initial={false}
      duration={0.18}
      type="fade"
      presenceMode="wait"
    >
      {loading ? (
        <RetentionLoading shape={loadingShape} />
      ) : (
        <AnalyticsTooltipProvider>
          <OverlayScrollbar
            className="pb-1"
            showEdgeMasks={embedded}
            maskClassName="w-4 from-card to-transparent"
          >
            <table
              className={cn(
                embedded
                  ? "[--retention-cohort-width:5.5rem] [--retention-size-width:4rem] [--retention-period-width:3.25rem]"
                  : RETENTION_TABLE_COLUMNS,
                "w-max min-w-full table-fixed border-separate border-spacing-0 text-left text-xs",
                // Dashboard cards share the data table's 32px header and
                // 16px edge, so the first column lines up with the title.
                embedded &&
                  "[&_thead_th]:h-8 [&_thead_th]:py-0 [&_tr>*:first-child]:pl-4",
              )}
            >
              <colgroup>
                <col className={RETENTION_COHORT_COLUMN} />
                <col className={RETENTION_SIZE_COLUMN} />
                {columns.map((index) => (
                  <col key={index} className={RETENTION_PERIOD_COLUMN} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  <th
                    className={cn(
                      RETENTION_COHORT_COLUMN,
                      "sticky left-0 z-40 truncate border-b bg-card py-2 pr-2 pl-3 font-medium text-muted-foreground",
                    )}
                  >
                    {labels.cohortDate}
                  </th>
                  <th
                    className={cn(
                      RETENTION_SIZE_COLUMN,
                      // Truncate rather than spill into the first period
                      // header when the column is narrow.
                      "sticky left-[var(--retention-cohort-width)] z-40 truncate border-r border-b bg-card px-2 py-2 text-right font-medium text-muted-foreground",
                    )}
                  >
                    <AnalyticsTooltipTarget
                      className="block truncate"
                      contentKey={`retention-header:${labels.cohortSize}`}
                      content={labels.cohortSize}
                    >
                      {labels.cohortSize}
                    </AnalyticsTooltipTarget>
                  </th>
                  {columns.map((index) => (
                    <th
                      key={index}
                      className={cn(
                        RETENTION_PERIOD_COLUMN,
                        "border-b px-1 py-2 text-center font-medium text-muted-foreground",
                      )}
                    >
                      {onSelectPeriod && index > 0 ? (
                        <button
                          type="button"
                          className={cn(
                            "block w-full cursor-pointer truncate outline-none hover:text-foreground focus-visible:underline",
                            selectedPeriod === index &&
                              "text-foreground underline underline-offset-4",
                          )}
                          title={retentionPeriodLabel(labels, index)}
                          aria-pressed={selectedPeriod === index}
                          onClick={() => onSelectPeriod(index)}
                        >
                          {retentionPeriodLabel(labels, index)}
                        </button>
                      ) : (
                        <span
                          className={cn(
                            "block truncate",
                            embedded && "text-[11px] tracking-tight",
                          )}
                          title={retentionPeriodLabel(labels, index)}
                        >
                          {retentionPeriodLabel(labels, index)}
                        </span>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {hasComparison && comparisonViewModel ? (
                  <>
                    <tr>
                      <th
                        className={cn(
                          RETENTION_COHORT_COLUMN,
                          "sticky left-0 z-30 truncate border-b bg-card py-2 pr-2 pl-3 font-medium text-muted-foreground",
                        )}
                      >
                        {labels.overallRetention}
                      </th>
                      <td
                        className={cn(
                          RETENTION_SIZE_COLUMN,
                          "sticky left-[var(--retention-cohort-width)] z-30 border-r border-b bg-card px-2 py-2 text-right font-mono whitespace-nowrap text-muted-foreground",
                        )}
                      >
                        {renderPairValue(
                          viewModel.summary.totalVisitors,
                          comparisonViewModel.comparison.summary.totalVisitors,
                        )}
                      </td>
                      {columns.map((index) => {
                        const currentAverage = retentionAverageAt(
                          viewModel,
                          index,
                        );
                        const comparisonAverage = retentionAverageAt(
                          comparisonViewModel.comparison,
                          index,
                        );
                        return (
                          <RetentionComparisonCell
                            key={index}
                            valueMode={valueMode}
                            locale={locale}
                            labels={labels}
                            current={null}
                            comparison={null}
                            currentCell={{
                              index,
                              visitors: currentAverage.visitors,
                              rate: currentAverage.rate ?? 0,
                              available: currentAverage.rate !== null,
                            }}
                            comparisonCell={{
                              index,
                              visitors: comparisonAverage.visitors,
                              rate: comparisonAverage.rate ?? 0,
                              available: comparisonAverage.rate !== null,
                            }}
                            currentTooltipDetail={
                              currentAverage.rate === null
                                ? labels.unavailableCell
                                : `${retentionPeriodLabel(labels, index)} · ${numberFormat(locale, currentAverage.visitors)} · ${percentFormat(locale, currentAverage.rate)}`
                            }
                            comparisonTooltipDetail={
                              comparisonAverage.rate === null
                                ? labels.unavailableCell
                                : `${retentionPeriodLabel(labels, index)} · ${numberFormat(locale, comparisonAverage.visitors)} · ${percentFormat(locale, comparisonAverage.rate)}`
                            }
                            comparisonLabel={resolvedComparisonLabel}
                            tooltipKey={`retention-overall:${index}:${currentAverage.rate ?? "unavailable"}:${comparisonAverage.rate ?? "unavailable"}`}
                          />
                        );
                      })}
                    </tr>
                    {comparisonViewModel.rows.map((row) => (
                      <tr key={row.key} className="group">
                        <th
                          className={cn(
                            RETENTION_COHORT_COLUMN,
                            "sticky left-0 z-30 border-b bg-card py-2 pr-2 pl-3 font-mono font-medium group-hover:bg-muted",
                          )}
                        >
                          <div className="grid h-8 grid-rows-2 items-center overflow-hidden leading-4">
                            <span className="truncate">
                              {row.current?.label ?? "--"}
                            </span>
                            <span className="truncate text-muted-foreground">
                              {row.comparison?.label ?? "--"}
                            </span>
                          </div>
                        </th>
                        <td
                          className={cn(
                            RETENTION_SIZE_COLUMN,
                            "sticky left-[var(--retention-cohort-width)] z-30 border-r border-b bg-card px-2 py-2 text-right font-mono tabular-nums whitespace-nowrap text-muted-foreground group-hover:bg-muted",
                          )}
                        >
                          {renderPairValue(
                            row.current?.size ?? null,
                            row.comparison?.size ?? null,
                          )}
                        </td>
                        {columns.map((index) => (
                          <RetentionComparisonCell
                            key={`${row.key}-${index}`}
                            valueMode={valueMode}
                            locale={locale}
                            labels={labels}
                            current={row.current}
                            comparison={row.comparison}
                            currentCell={retentionCellAt(row.current, index)}
                            comparisonCell={retentionCellAt(
                              row.comparison,
                              index,
                            )}
                            comparisonLabel={resolvedComparisonLabel}
                            tooltipKey={`retention-cell:${row.key}:${index}`}
                          />
                        ))}
                      </tr>
                    ))}
                  </>
                ) : (
                  <>
                    <tr>
                      <th
                        className={cn(
                          RETENTION_COHORT_COLUMN,
                          "sticky left-0 z-30 truncate border-b bg-card py-2 pr-2 pl-3 font-medium text-muted-foreground",
                        )}
                      >
                        {labels.overallRetention}
                      </th>
                      <td
                        className={cn(
                          RETENTION_SIZE_COLUMN,
                          "sticky left-[var(--retention-cohort-width)] z-30 border-r border-b bg-card px-2 py-2 text-right font-mono whitespace-nowrap text-muted-foreground",
                        )}
                      >
                        {numberFormat(locale, viewModel.summary.totalVisitors)}
                      </td>
                      {viewModel.periodAverages.map((average) => {
                        const tooltipItems =
                          average.rate === null
                            ? [
                                {
                                  label: retentionPeriodLabel(
                                    labels,
                                    average.index,
                                  ),
                                  value: labels.unavailableCell,
                                },
                              ]
                            : [
                                {
                                  label: labels.overallRetention,
                                  value: retentionPeriodLabel(
                                    labels,
                                    average.index,
                                  ),
                                },
                                {
                                  label: labels.visitorsDetail,
                                  value: numberFormat(locale, average.visitors),
                                },
                                {
                                  label: labels.rateDetail,
                                  value: percentFormat(locale, average.rate),
                                },
                              ];
                        const tooltip = tooltipItems
                          .map((item) => `${item.label}: ${item.value}`)
                          .join("\n");
                        return (
                          <td
                            key={average.index}
                            className={cn(
                              RETENTION_PERIOD_COLUMN,
                              "border-b border-r p-1 align-middle",
                            )}
                          >
                            <DetailsTooltipTarget
                              className="block"
                              locale={locale}
                              request={{
                                key: `retention-overall:${average.index}:${average.rate ?? "unavailable"}`,
                                items: tooltipItems,
                              }}
                            >
                              <button
                                type="button"
                                className={cn(
                                  "flex h-8 w-full items-center justify-center font-mono text-[11px] tabular-nums outline-none ring-0 transition-transform hover:scale-[1.035] focus-visible:ring-2 focus-visible:ring-ring/70",
                                  average.rate === null &&
                                    "text-muted-foreground",
                                )}
                                style={retentionCellStyle(
                                  average.rate ?? 0,
                                  average.rate !== null,
                                )}
                                aria-label={tooltip}
                              >
                                {average.rate === null
                                  ? "--"
                                  : valueMode === "count"
                                    ? numberFormat(locale, average.visitors)
                                    : percentFormat(locale, average.rate)}
                              </button>
                            </DetailsTooltipTarget>
                          </td>
                        );
                      })}
                    </tr>
                    {viewModel.cohorts.map((cohort) => {
                      const marks = annotationGroups.get(cohort.bucket);
                      const selected = Boolean(
                        selectedCohorts?.includes(cohort.bucket),
                      );
                      return (
                        <tr
                          key={cohort.bucket}
                          data-retention-annotations={
                            marks?.length || undefined
                          }
                          className={cn(
                            "group",
                            marks?.length &&
                              "[&>td:not(.sticky)]:relative [&>*]:before:pointer-events-none [&>*]:before:absolute [&>*]:before:inset-x-0 [&>*]:before:top-0 [&>*]:before:z-10 [&>*]:before:border-t [&>*]:before:border-dashed [&>*]:before:border-muted-foreground/60",
                          )}
                        >
                          <th
                            title={cohort.label}
                            className={cn(
                              RETENTION_COHORT_COLUMN,
                              "sticky left-0 z-30 truncate border-b bg-card py-2 pr-2 pl-3 font-mono font-medium group-hover:bg-muted",
                            )}
                          >
                            {marks?.length ? (
                              <AnnotationTooltip
                                items={marks}
                                formatTime={formatAnnotationTime}
                                side="right"
                              >
                                <span
                                  tabIndex={0}
                                  {...(onToggleCohort
                                    ? {
                                        role: "button",
                                        "aria-pressed": selected,
                                        onClick: () =>
                                          onToggleCohort(cohort.bucket),
                                        onKeyDown: (event: KeyboardEvent) => {
                                          if (
                                            event.key !== "Enter" &&
                                            event.key !== " "
                                          )
                                            return;
                                          event.preventDefault();
                                          onToggleCohort(cohort.bucket);
                                        },
                                      }
                                    : {})}
                                  aria-label={annotationAccessibleLabel(
                                    marks,
                                    formatAnnotationTime,
                                  )}
                                  data-annotation-trigger=""
                                  className="flex min-w-0 items-center gap-1 cursor-default outline-none focus-visible:underline"
                                >
                                  <span className="truncate">
                                    {cohort.label}
                                  </span>
                                  <span
                                    data-retention-annotation-count=""
                                    className="shrink-0 text-[10px] text-muted-foreground"
                                  >
                                    +{marks.length}
                                  </span>
                                </span>
                              </AnnotationTooltip>
                            ) : onToggleCohort ? (
                              <button
                                type="button"
                                className={cn(
                                  "block w-full cursor-pointer truncate text-left outline-none focus-visible:underline",
                                  selected && "underline underline-offset-4",
                                )}
                                aria-pressed={selected}
                                onClick={() => onToggleCohort(cohort.bucket)}
                              >
                                {cohort.label}
                              </button>
                            ) : (
                              cohort.label
                            )}
                          </th>
                          <td
                            className={cn(
                              RETENTION_SIZE_COLUMN,
                              "sticky left-[var(--retention-cohort-width)] z-30 border-r border-b bg-card px-2 py-2 text-right font-mono tabular-nums whitespace-nowrap text-muted-foreground group-hover:bg-muted",
                            )}
                          >
                            {numberFormat(locale, cohort.size)}
                          </td>
                          {cohort.cells.map((cell) => (
                            <RetentionCell
                              key={`${cohort.bucket}-${cell.index}`}
                              locale={locale}
                              labels={labels}
                              cohort={cohort}
                              cell={cell}
                              valueMode={valueMode}
                              onSelect={onSelectCell}
                            />
                          ))}
                        </tr>
                      );
                    })}
                  </>
                )}
              </tbody>
            </table>
          </OverlayScrollbar>
        </AnalyticsTooltipProvider>
      )}
    </AutoTransition>
  );
  if (embedded)
    return <div className="h-full min-h-0 overflow-y-auto">{body}</div>;

  return (
    <Card>
      <CardHeader className="gap-3 md:grid-cols-[1fr_auto]">
        <div className="space-y-1">
          <CardTitle className="inline-flex items-center gap-2">
            <RiRepeat2Line className="size-4" />
            {labels.matrixTitle}
          </CardTitle>
          <CardDescription>{labels.matrixSubtitle}</CardDescription>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 text-[11px] text-muted-foreground md:justify-self-end">
          {hasComparison ? (
            <>
              <span className="inline-flex items-center gap-1">
                <span className="size-2 bg-chart-4" aria-hidden="true" />
                {labels.compareCurrentPeriod}
              </span>
              <span className="inline-flex items-center gap-1">
                <span
                  className="size-2 bg-chart-secondary-4"
                  aria-hidden="true"
                />
                {resolvedComparisonLabel}
              </span>
            </>
          ) : null}
          <span>{labels.legendLow}</span>
          <span
            aria-hidden="true"
            className="relative h-2 w-28 overflow-hidden border bg-muted"
          >
            <span
              className="absolute inset-y-0 right-0 w-[76%]"
              style={{
                background:
                  "linear-gradient(90deg, var(--color-muted) 0%, color-mix(in oklab, var(--color-chart-4) 16%, var(--color-muted)) 22%, color-mix(in oklab, var(--color-chart-4) 28%, var(--color-muted)) 46%, color-mix(in oklab, var(--color-chart-4) 42%, var(--color-muted)) 72%, color-mix(in oklab, var(--color-chart-4) 54%, var(--color-muted)) 100%)",
              }}
            />
          </span>
          <span>{labels.legendHigh}</span>
          {actions}
        </div>
      </CardHeader>
      <CardContent className="px-0">{body}</CardContent>
    </Card>
  );
});

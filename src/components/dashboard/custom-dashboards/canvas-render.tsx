import { useLayoutEffect, useMemo, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Tabs, TabsList, TabsTrigger } from "@insightflare/ui/tabs";

import {
  type ColumnRef,
  type DatasetValue,
  type TypedDataset,
  UNIT_DIMENSION,
} from "@/lib/analytics/dataset";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { VisualizationV2 } from "@/lib/custom-dashboards/contract/visualization-v2";
import { localizeCanvasStatisticLabels } from "@/lib/custom-dashboards/query/canvas-statistic-labels";
import {
  buildCanvasViewModel,
  type CanvasViewModel,
  formatCanvasFieldCell,
} from "@/lib/custom-dashboards/query/canvas-view-model";
import dynamic from "@/lib/dynamic";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import {
  canvasMetricPolarity,
  CanvasReferenceChange,
} from "./canvas-metric-presentation";
import { CardShell, type CardStatus } from "./card-shell";

export type CanvasSelection = {
  readonly kind: "category" | "range";
  readonly field: ColumnRef;
  readonly values: readonly DatasetValue[];
};

export interface CanvasPlotProps {
  readonly model: CanvasViewModel;
  /** The card's title, as shown in its header. */
  readonly title?: string;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly focus?: boolean;
  /** Measured too short to hold both a plot and a wrapped legend. */
  readonly short?: boolean;
  readonly onSelect?: (selection: CanvasSelection) => void;
  /** Series names by dataset, for series read from different queries. */
  readonly seriesLabels?: Readonly<Record<string, string>>;
}

interface CanvasRenderProps {
  readonly visual: VisualizationV2;
  readonly datasets: readonly TypedDataset[];
  readonly reference?: readonly TypedDataset[];
  readonly title: string;
  readonly demoSampled?: boolean;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly status?: CardStatus;
  readonly focus?: boolean;
  /** What the figures cover, such as the source and filter; shown in focus. */
  readonly context?: readonly string[];
  readonly note?: string;
  readonly onSelect?: CanvasPlotProps["onSelect"];
  readonly seriesLabels?: CanvasPlotProps["seriesLabels"];
  /** The reference is the same window under another filter, not a period before. */
  readonly sameWindow?: boolean;
}

const EMPTY_DATASETS: readonly TypedDataset[] = [];

/** Below this height in pixels, a wrapped legend leaves no room to plot. */
const SHORT_PLOT = 120;

/** Single-value meters whose scalar total is shown against a range or target. */
const METER_PRESETS = new Set(["gauge", "bullet", "progress"]);

/** A scalar total that matched nothing: counts are 0 and every other measure is null. */
function matchedNothing(dataset: TypedDataset): boolean {
  const [row, ...rest] = dataset.rows;
  if (dataset.kind !== "table" || !row || rest.length || row.key.length)
    return false;
  return dataset.columns.every(({ id, aggregation }) => {
    const cell = row.values[id];
    return (
      !cell ||
      cell.kind !== "value" ||
      (aggregation === "count" && cell.value === 0)
    );
  });
}

/** Whether a built canvas draws, reports an error or shows the shared no-data notice. */
export function canvasReadyStatus(
  model: CanvasViewModel,
  datasets: readonly TypedDataset[],
): "ready" | "error" | "empty" {
  const nothingRead = datasets.every(({ rows }) => !rows.length);
  // Fields named by the data, such as pivoted series, and totals to take a
  // share of only exist once there are rows: their absence is not a fault.
  if (model.issues.length)
    return datasets.length && nothingRead ? "empty" : "error";
  if (model.family === "content") return "ready";
  // A transform may discard every row while its input still has data.
  // Only the current datasets bound to the chart can supply marks.
  const bound = Object.values(model.roles).flat();
  if (bound.length && bound.every(({ dataset }) => !dataset.rows.length))
    return "empty";
  return nothingRead ||
    (METER_PRESETS.has(model.presetId ?? "") &&
      datasets.every((set) => !set.rows.length || matchedNothing(set)))
    ? "empty"
    : "ready";
}

const mixesUnits = (dataset: TypedDataset | undefined) =>
  new Set(
    dataset?.rows.flatMap(({ values }) => {
      const unit = values[UNIT_DIMENSION];
      return unit ? [JSON.stringify(unit)] : [];
    }),
  ).size > 1;

/** The chart's one measure over everything read, with its previous total. */
export function focusTotal(model: CanvasViewModel, locale: Locale) {
  if (["metric", "table", "content"].includes(model.family)) return null;
  const role = (["value", "values", "weight"] as const).find(
    (name) => model.roles[name]?.length,
  );
  if (!role) return null;
  const [field, more] = model.roles[role]!;
  if (!field || more || field.column.role !== "measure") return null;
  const total = field.dataset.totals?.[field.column.id];
  if (total?.kind !== "value") return null;
  const reference = model.referenceRoles[role]?.[0]?.dataset;
  if (mixesUnits(field.dataset) || mixesUnits(reference)) return null;
  const before = reference?.totals?.[field.column.id];
  return {
    field,
    text: formatCanvasFieldCell(total, locale, field, model.visual),
    current: Number(total.value),
    reference: before?.kind === "value" ? Number(before.value) : undefined,
  };
}

/** The dates the figures cover. */
function focusRange(datasets: readonly TypedDataset[], locale: Locale) {
  const window = datasets[0]?.metadata.window;
  if (!window || window.toMs <= window.fromMs) return null;
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: window.timeZone,
  }).formatRange(window.fromMs, window.toMs - 1);
}

function PlotLoading({ messages }: Pick<CanvasPlotProps, "messages">) {
  return (
    <div
      role="status"
      aria-label={messages.common.loading}
      className="min-h-0 flex-1"
    />
  );
}

const CanvasBasicPlot = dynamic<CanvasPlotProps>(
  () => import("./canvas-plot-basic").then((m) => m.CanvasBasicPlot),
  { loading: PlotLoading },
);
const CanvasDataTable = dynamic<
  Pick<CanvasPlotProps, "model" | "locale" | "messages" | "focus">
>(() => import("./canvas-plot-basic").then((m) => m.CanvasDataTable), {
  loading: PlotLoading,
});
const CanvasCartesianPlot = dynamic<CanvasPlotProps>(
  () => import("./canvas-plot-cartesian").then((m) => m.CanvasCartesianPlot),
  { loading: PlotLoading },
);
const CanvasSpatialPlot = dynamic<CanvasPlotProps>(
  () => import("./canvas-plot-spatial").then((m) => m.CanvasSpatialPlot),
  { loading: PlotLoading },
);
const CanvasSpecializedPlot = dynamic<CanvasPlotProps>(
  () =>
    import("./canvas-plot-specialized").then((m) => m.CanvasSpecializedPlot),
  { loading: PlotLoading },
);

function CanvasPlot(props: CanvasPlotProps) {
  switch (props.model.family) {
    case "cartesian":
      return <CanvasCartesianPlot {...props} />;
    case "matrix":
    case "calendar":
    case "hierarchy":
      return <CanvasSpatialPlot {...props} />;
    case "geographic":
    case "funnel":
    case "cohort":
      return <CanvasSpecializedPlot {...props} />;
    case "content":
    case "metric":
    case "radial":
    case "table":
      return <CanvasBasicPlot {...props} />;
  }
}

/** Display only. The same authorized output is supplied to grid, editor preview and Focus. */
export function CanvasRender({
  visual,
  datasets,
  reference = EMPTY_DATASETS,
  title,
  demoSampled,
  size,
  locale,
  messages,
  status = "ready",
  focus,
  context,
  note,
  onSelect,
  seriesLabels,
  sameWindow,
}: CanvasRenderProps) {
  const runtimeMessages: AppMessages = getRuntimeMessages(locale);
  const canvasMessages = runtimeMessages.customDashboards.canvas;
  const model = useMemo(
    () =>
      buildCanvasViewModel(
        visual,
        localizeCanvasStatisticLabels(datasets, canvasMessages.statistics),
        localizeCanvasStatisticLabels(reference, canvasMessages.statistics),
        size,
      ),
    [visual, datasets, reference, size, canvasMessages],
  );
  const [dataOpen, setDataOpen] = useState(false);
  const [short, setShort] = useState(false);
  // State, not a ref: the card's fade mounts the plot some time after it is
  // ready. Measured before paint, so its layout never changes on screen.
  const [element, setElement] = useState<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!element) return;
    const measure = () =>
      setShort(element.clientHeight > 0 && element.clientHeight < SHORT_PLOT);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  const copy = canvasMessages.render;
  // A category the reference lacks is new only when a period before was read
  // whole.
  const unknownReference =
    sameWindow ||
    model.reference.some(
      ({ metadata }) =>
        metadata.truncated ||
        metadata.completeness === "partial" ||
        Boolean(metadata.cursor),
    );
  const plotMessages = useMemo<AppMessages>(
    () =>
      unknownReference
        ? {
            ...messages,
            dashboardHeader: sameWindow
              ? {
                  ...messages.dashboardHeader,
                  previousPeriod: canvasMessages.render.comparison,
                }
              : messages.dashboardHeader,
            customDashboards: {
              ...messages.customDashboards,
              card: {
                ...messages.customDashboards?.card,
                newInPeriod: "—",
              },
            },
          }
        : messages,
    [messages, canvasMessages, sameWindow, unknownReference],
  );
  const readyStatus = canvasReadyStatus(model, datasets);
  const campaignEmpty =
    readyStatus === "empty" &&
    model.roles.category?.[0]?.column.dimensionIdentity ===
      JSON.stringify(["visit", "utmCampaign"]) &&
    datasets.some((dataset) => dataset.rows.length);
  // Shares of only the returned rows of a breakdown, whose categories may
  // overlap, say so.
  const returnedShare =
    model.roles.weight?.[0]?.dataset.metadata.categoryShare?.basis ===
    "returned-counts";
  const rankLimit = Object.values(model.roles)
    .flat()
    .find((field) => field.dataset.metadata.rankLimit)?.dataset
    .metadata.rankLimit;
  const domainFacts = [...model.datasets, ...model.reference].map(
    ({ metadata }) => metadata.provider,
  );
  const domainFlag = (flag: "provisionalRates" | "unconvertedCurrencies") =>
    domainFacts.some((facts) => {
      if (!facts || typeof facts !== "object" || !(flag in facts)) return false;
      const value = (facts as Record<string, unknown>)[flag];
      return value === true || (Array.isArray(value) && value.length > 0);
    });
  const caveats = [
    note,
    domainFlag("provisionalRates")
      ? runtimeMessages.revenue.provisionalNotice
      : null,
    domainFlag("unconvertedCurrencies") ? copy.domainMissingRates : null,
    returnedShare ? messages.customDashboards.returnedCategoryShare : null,
    rankLimit
      ? formatI18nTemplate(copy.rankLimit, {
          count: rankLimit.toLocaleString(locale),
        })
      : model.partial
        ? copy.partial
        : null,
    model.approximate ? copy.approximate : null,
    model.precisionUnknown ? copy.precision : null,
    demoSampled ? copy.demoSampleHint : model.mock ? copy.mock : null,
    ...model.issues.map(
      ({ path, suggestion }) => `${path.join(".")}: ${suggestion}`,
    ),
  ].filter((value): value is string => Boolean(value));
  const showData =
    focus && model.family !== "table" && model.family !== "content";
  const selection =
    model.partial ||
    model.approximate ||
    (visual.mode === "spec" &&
      (visual.interaction.selection === "none" ||
        !visual.interaction.crossFilter))
      ? undefined
      : onSelect;

  const total = focus ? focusTotal(model, locale) : null;
  const table = (
    <CanvasDataTable model={model} locale={locale} messages={messages} focus />
  );
  const plot = (
    <CanvasPlot
      model={model}
      title={title}
      // Focus has room for each chart's richest layout.
      size={focus ? "bigCube" : size}
      locale={locale}
      messages={plotMessages}
      focus={focus}
      short={short}
      onSelect={selection}
      seriesLabels={seriesLabels}
    />
  );

  return (
    <CardShell
      bare={focus}
      emptyText={campaignEmpty ? copy.noCampaign : undefined}
      meta={demoSampled ? copy.demoSample : undefined}
      title={title}
      status={status === "ready" ? readyStatus : status}
      messages={messages}
      note={status === "ready" ? caveats.join(" \u00b7 ") || undefined : note}
    >
      {status === "ready" && readyStatus === "ready" ? (
        <div
          ref={setElement}
          /* CardShell mounts this inside its h-full block transition wrapper; flex-1 alone does not give Recharts a definite height. */
          className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden"
          data-canvas-preset={model.presetId ?? "spec"}
          data-canvas-plot
          data-canvas-completeness={model.partial ? "partial" : "complete"}
          data-canvas-precision={
            model.approximate
              ? "approximate"
              : model.precisionUnknown
                ? "unknown"
                : "exact"
          }
        >
          {focus ? (
            <div className="flex shrink-0 flex-wrap items-start justify-between gap-3 px-4 pb-3">
              <div className="min-w-0 space-y-2">
                <p
                  className="text-xs text-muted-foreground"
                  data-canvas-context
                >
                  {[
                    focusRange(datasets, locale),
                    ...(context ?? []),
                    ...caveats,
                  ]
                    .filter(Boolean)
                    .join(" \u00b7 ")}
                </p>
                {total ? (
                  <p className="flex items-baseline gap-2">
                    <span className="font-mono text-2xl font-semibold tabular-nums">
                      {total.text}
                    </span>
                    {total.reference !== undefined ? (
                      <CanvasReferenceChange
                        current={total.current}
                        reference={total.reference}
                        label={plotMessages.dashboardHeader?.previousPeriod}
                        fresh={plotMessages.customDashboards.card?.newInPeriod}
                        polarity={canvasMetricPolarity(
                          total.field,
                          model.visual,
                        )}
                      />
                    ) : null}
                  </p>
                ) : null}
              </div>
              {showData ? (
                <Tabs
                  value={dataOpen ? "data" : "chart"}
                  onValueChange={(value) => setDataOpen(value === "data")}
                >
                  <TabsList>
                    <TabsTrigger value="chart">{copy.chart}</TabsTrigger>
                    <TabsTrigger value="data">{copy.data}</TabsTrigger>
                  </TabsList>
                </Tabs>
              ) : null}
            </div>
          ) : null}
          {showData ? (
            <div className="min-h-0 flex-1">
              <AutoTransition
                transitionKey={dataOpen ? "data" : "chart"}
                type="fade"
                duration={0.18}
                initial={false}
                className="h-full"
              >
                <div className="flex h-full min-h-0 flex-col">
                  {dataOpen ? table : plot}
                </div>
              </AutoTransition>
            </div>
          ) : (
            plot
          )}
        </div>
      ) : null}
    </CardShell>
  );
}

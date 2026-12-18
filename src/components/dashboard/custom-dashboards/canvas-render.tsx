import { useEffect, useMemo, useRef, useState } from "react";

import type {
  ColumnRef,
  DatasetValue,
  TypedDataset,
} from "@/lib/analytics/dataset";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { VisualizationV2 } from "@/lib/custom-dashboards/contract/visualization-v2";
import { localizeCanvasStatisticLabels } from "@/lib/custom-dashboards/query/canvas-statistic-labels";
import dynamic from "@/lib/dynamic";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

import {
  buildCanvasViewModel,
  type CanvasViewModel,
} from "./canvas-view-model";
import { CardShell, type CardStatus } from "./card-shell";

export type CanvasSelection = {
  readonly kind: "category" | "range";
  readonly field: ColumnRef;
  readonly values: readonly DatasetValue[];
};

export interface CanvasPlotProps {
  readonly model: CanvasViewModel;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly focus?: boolean;
  readonly density?: "compact" | "standard" | "detailed";
  readonly onSelect?: (selection: CanvasSelection) => void;
  readonly legacySourceLabels?: Readonly<Record<string, string>>;
}

interface CanvasRenderProps {
  readonly visual: VisualizationV2;
  readonly datasets: readonly TypedDataset[];
  readonly reference?: readonly TypedDataset[];
  readonly title: string;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly status?: CardStatus;
  readonly focus?: boolean;
  readonly note?: string;
  readonly legacy?: boolean;
  readonly onSelect?: CanvasPlotProps["onSelect"];
  readonly legacySourceLabels?: CanvasPlotProps["legacySourceLabels"];
}

const EMPTY_DATASETS: readonly TypedDataset[] = [];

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
  if (model.issues.length) return "error";
  if (model.family === "content") return "ready";
  return datasets.every(({ rows }) => !rows.length) ||
    (METER_PRESETS.has(model.presetId ?? "") &&
      datasets.every((set) => !set.rows.length || matchedNothing(set)))
    ? "empty"
    : "ready";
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
  if (
    props.model.legacy &&
    (props.model.presetId === "ratio-bar" ||
      props.model.presetId === "category-bar")
  )
    return <CanvasBasicPlot {...props} />;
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
  size,
  locale,
  messages,
  status = "ready",
  focus,
  note,
  legacy = false,
  onSelect,
  legacySourceLabels,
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
        legacy,
      ),
    [visual, datasets, reference, size, legacy, canvasMessages],
  );
  const [dataOpen, setDataOpen] = useState(false);
  const [width, setWidth] = useState(0);
  const measure = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = measure.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [status, model.issues.length]);

  const copy = canvasMessages.render;
  const density =
    width > 0 && width < 300
      ? "compact"
      : focus || width >= 520
        ? "detailed"
        : "standard";
  const readyStatus = canvasReadyStatus(model, datasets);
  const returnedShare =
    model.legacy &&
    (model.presetId === "donut" || model.presetId === "ratio-bar") &&
    model.roles.weight?.[0]?.dataset.metadata.legacyCategoryShare?.basis ===
      "returned-counts";
  const caveats = [
    note,
    returnedShare ? messages.customDashboards.returnedCategoryShare : null,
    model.partial ? copy.partial : null,
    model.approximate ? copy.approximate : null,
    model.precisionUnknown ? copy.precision : null,
    model.mock ? copy.mock : null,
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

  return (
    <CardShell
      title={title}
      status={status === "ready" ? readyStatus : status}
      messages={messages}
      note={status === "ready" ? caveats.join(" \u00b7 ") || undefined : note}
    >
      {status === "ready" && readyStatus === "ready" ? (
        <div
          ref={measure}
          /* CardShell mounts this inside its h-full block transition wrapper; flex-1 alone does not give Recharts a definite height. */
          className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden"
          data-canvas-preset={model.presetId ?? "spec"}
          data-canvas-density={density}
          data-canvas-completeness={model.partial ? "partial" : "complete"}
          data-canvas-precision={
            model.approximate
              ? "approximate"
              : model.precisionUnknown
                ? "unknown"
                : "exact"
          }
        >
          {showData ? (
            <button
              type="button"
              aria-expanded={dataOpen}
              onClick={() => setDataOpen((open) => !open)}
              className="mx-4 w-fit text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
            >
              {dataOpen ? copy.close : copy.data}
            </button>
          ) : null}
          {dataOpen && showData ? (
            <CanvasDataTable
              model={model}
              locale={locale}
              messages={messages}
              focus
            />
          ) : (
            <CanvasPlot
              model={model}
              size={size}
              locale={locale}
              messages={messages}
              focus={focus}
              density={density}
              onSelect={selection}
              legacySourceLabels={legacySourceLabels}
            />
          )}
        </div>
      ) : null}
    </CardShell>
  );
}

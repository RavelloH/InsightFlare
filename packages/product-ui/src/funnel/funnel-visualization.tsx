import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Skeleton } from "@insightflare/ui/skeleton";
import { RiArrowDownLine, RiArrowUpLine } from "@remixicon/react";

import { SvgTooltipLayer, useSvgBox } from "../charts/chart-svg-kit";
import {
  numberFormat,
  percentFormat,
  signedPercentFormat,
} from "../number-format";

export interface FunnelVisualizationLabels {
  readonly overallConversion: string;
  readonly converted: string;
}

export interface FunnelStepMetrics {
  readonly conversionRate: number;
  readonly dropOffRate: number;
}

export interface FunnelVisualizationStepDefinition {
  readonly id: string;
  readonly label: string;
}

export interface FunnelVisualizationReadyStep extends FunnelVisualizationStepDefinition {
  /** The label a narrow funnel shows instead. */
  readonly shortLabel?: string;
  readonly metrics?: FunnelStepMetrics;
}

export interface FunnelVisualizationSummary {
  readonly overallConversionRate: number;
  readonly convertedProgressions: number;
  readonly totalProgressions: number;
}

export type FunnelComparisonState =
  | { readonly state: "loading" }
  | {
      readonly state: "ready";
      readonly steps: ReadonlyArray<FunnelVisualizationReadyStep>;
      readonly summary?: FunnelVisualizationSummary;
    };

interface FunnelVisualizationBaseProps {
  readonly locale: string;
  readonly labels: FunnelVisualizationLabels;
  readonly comparison?: FunnelComparisonState;
  /** How a change against the comparison reads: of the rate, or in points. */
  readonly change?: "relative" | "difference";
  /** Mark each step with its index, for a tooltip layer around the funnel. */
  readonly tipped?: boolean;
  /** For a narrow container: a small step number beside the label. */
  readonly narrow?: boolean;
}

export type FunnelVisualizationProps =
  | (FunnelVisualizationBaseProps & {
      readonly state: "loading";
      readonly steps: ReadonlyArray<FunnelVisualizationStepDefinition>;
    })
  | (FunnelVisualizationBaseProps & {
      readonly state: "ready";
      readonly steps: ReadonlyArray<FunnelVisualizationReadyStep>;
      readonly summary?: FunnelVisualizationSummary;
    });

export interface FunnelChangeRateInlineProps {
  readonly value: number | null;
  readonly locale?: string;
}

export function funnelComparisonChange(
  current?: number,
  comparison?: number,
): number | null {
  const currentValue = Number(current);
  const comparisonValue = Number(comparison);
  if (
    !Number.isFinite(currentValue) ||
    !Number.isFinite(comparisonValue) ||
    comparisonValue === 0
  ) {
    return null;
  }
  return ((currentValue - comparisonValue) / comparisonValue) * 100;
}

function formatChangeRate(locale: string, value: number | null): string | null {
  if (value === null) return null;
  return signedPercentFormat(locale, value);
}

function changeRateClass(value: number | null): string {
  if (value === null) return "text-muted-foreground";
  return value >= 0 ? "text-metric-positive" : "text-metric-negative";
}

/** The difference of two rates, in points written as a percentage. */
function rateDifference(current?: number, comparison?: number) {
  return current === undefined || comparison === undefined
    ? null
    : (current - comparison) * 100;
}

export function FunnelChangeRateInline({
  value,
  locale = "en-US",
}: FunnelChangeRateInlineProps) {
  if (value === null) return null;
  const Icon = value >= 0 ? RiArrowUpLine : RiArrowDownLine;
  return (
    <span
      className={`inline-flex shrink-0 items-end gap-0.5 font-mono text-xs leading-none ${changeRateClass(value)}`}
    >
      <Icon className="size-3.5" />
      {formatChangeRate(locale, value)}
    </span>
  );
}

const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

const OUTSIDE_LABEL_OFFSET_PX = 6; // translateX(0.375rem)
const OUTSIDE_LABEL_PADDING_PX = 4; // pl-1
const OUTSIDE_LABEL_EDGE_MARGIN_PX = 4;
const INSIDE_LABEL_PADDING_PX = 12; // pr-1.5 + left breathing room
const LABEL_CHAR_WIDTH_PX = 7.2; // conservative 11px monospace glyph width
const FALLBACK_TRACK_WIDTH_PX = 240;

/**
 * Decides whether a funnel step's percentage label should render inside the
 * filled bar instead of to its right based on actual available track width and
 * label width so labels never clip against the overflow-hidden bar track.
 */
export function shouldPlaceFunnelLabelInside(
  barRate: number,
  labelText: string,
  trackWidthPx: number | null,
  measuredTextWidthPx?: number | null,
): boolean {
  const clampedRate = Math.max(0, Math.min(1, barRate));
  if (clampedRate <= 0) return false;
  if (clampedRate >= 1) return true;

  const textWidth =
    measuredTextWidthPx && measuredTextWidthPx > 0
      ? measuredTextWidthPx
      : Math.ceil(labelText.length * LABEL_CHAR_WIDTH_PX);
  const requiredOutside =
    OUTSIDE_LABEL_OFFSET_PX +
    OUTSIDE_LABEL_PADDING_PX +
    textWidth +
    OUTSIDE_LABEL_EDGE_MARGIN_PX;
  const effectiveTrackWidth =
    trackWidthPx && trackWidthPx > 0 ? trackWidthPx : FALLBACK_TRACK_WIDTH_PX;
  const availableRight = (1 - clampedRate) * effectiveTrackWidth;

  if (availableRight >= requiredOutside) {
    return false;
  }

  const filledWidth = Math.max(0.02, clampedRate) * effectiveTrackWidth;
  return (
    filledWidth >= textWidth + INSIDE_LABEL_PADDING_PX ||
    filledWidth > availableRight
  );
}

function FunnelStepBar({
  loading,
  rate,
  barRate,
  labelText,
}: {
  readonly loading: boolean;
  readonly rate: number;
  readonly barRate: number;
  readonly labelText: string;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const [trackWidth, setTrackWidth] = useState<number | null>(null);
  const [measuredTextWidth, setMeasuredTextWidth] = useState<number | null>(
    null,
  );

  useIsomorphicLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const updateTrack = (width: number) => {
      const rounded = Math.round(width);
      if (rounded > 0) {
        setTrackWidth((current) => (current === rounded ? current : rounded));
      }
    };
    updateTrack(track.getBoundingClientRect().width || track.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) updateTrack(entry.contentRect.width);
    });
    observer.observe(track);
    return () => observer.disconnect();
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (loading) return;
    const label = labelRef.current;
    if (!label) return;
    const rect = label.getBoundingClientRect();
    if (rect.width <= 0) return;
    const style = getComputedStyle(label);
    const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
    const paddingRight = Number.parseFloat(style.paddingRight) || 0;
    const textWidth = Math.ceil(
      Math.max(0, rect.width - paddingLeft - paddingRight),
    );
    if (textWidth > 0) {
      setMeasuredTextWidth((current) =>
        current === textWidth ? current : textWidth,
      );
    }
  }, [loading, labelText, trackWidth]);

  const filledWidthPercent = barRate <= 0 ? 0 : Math.max(2, barRate * 100);
  const labelInsideBar = shouldPlaceFunnelLabelInside(
    barRate,
    labelText,
    trackWidth,
    measuredTextWidth,
  );

  return (
    <div ref={trackRef} className="relative h-4 overflow-hidden bg-muted">
      <AutoTransition
        initial={false}
        transitionKey={loading ? "loading" : rate}
        duration={0.18}
        type="fade"
        presenceMode="wait"
        className="absolute inset-0"
      >
        {loading ? (
          <Skeleton key="loading" className="h-full w-full" />
        ) : (
          <div key="ready" className="relative h-full w-full">
            <div
              className="absolute inset-y-0 left-0 bg-primary transition-[width] motion-reduce:transition-none"
              style={{ width: `${filledWidthPercent}%` }}
            />
            <span
              ref={labelRef}
              data-funnel-label-placement={
                labelInsideBar ? "inside" : "outside"
              }
              className={
                labelInsideBar
                  ? "absolute inset-y-0 flex items-center whitespace-nowrap pr-1.5 font-mono text-[11px] font-medium leading-none text-primary-foreground"
                  : "absolute inset-y-0 flex items-center whitespace-nowrap pl-1 font-mono text-[11px] font-medium leading-none text-muted-foreground"
              }
              style={
                labelInsideBar
                  ? {
                      right: `${100 - filledWidthPercent}%`,
                    }
                  : {
                      left: `${barRate * 100}%`,
                      transform: "translateX(0.375rem)",
                    }
              }
            >
              {labelText}
            </span>
          </div>
        )}
      </AutoTransition>
    </div>
  );
}

export function FunnelVisualization(props: FunnelVisualizationProps) {
  const { state, locale, labels, comparison } = props;
  const loading = state === "loading";
  const currentSummary = state === "ready" ? props.summary : undefined;
  const currentSteps: ReadonlyArray<FunnelVisualizationReadyStep> =
    state === "ready"
      ? props.steps
      : props.steps.map((step) => ({ ...step, metrics: undefined }));
  const comparisonSteps =
    comparison?.state === "ready" ? comparison.steps : undefined;
  const comparisonSummary =
    comparison?.state === "ready" ? comparison.summary : undefined;
  const comparisonLoading = comparison?.state === "loading";
  const hasComparison = Boolean(comparison);
  const overallComparisonChange = (
    props.change === "difference" ? rateDifference : funnelComparisonChange
  )(
    currentSummary?.overallConversionRate,
    comparisonSummary?.overallConversionRate,
  );
  const convertedProgressions = currentSummary?.convertedProgressions ?? 0;
  const totalProgressions = currentSummary?.totalProgressions ?? 0;

  return (
    <div className="min-w-0 space-y-4">
      <AutoResizer className="min-w-0" duration={0.2}>
        <AutoTransition
          initial={false}
          transitionKey={
            loading || !currentSummary
              ? "loading"
              : `${currentSummary.overallConversionRate}:${convertedProgressions}/${totalProgressions}`
          }
          duration={0.18}
          type="fade"
          presenceMode="wait"
          className="min-h-7"
        >
          {loading || !currentSummary ? (
            <Skeleton key="loading" className="h-7 w-52 max-w-full" />
          ) : (
            <div
              key="ready"
              className="flex min-w-0 flex-wrap items-baseline gap-x-5 gap-y-1 text-xs text-muted-foreground"
            >
              <span className="inline-flex items-baseline gap-x-2">
                <span className="font-mono text-xl font-semibold leading-7 text-foreground">
                  {percentFormat(locale, currentSummary.overallConversionRate)}
                </span>
                <span>{labels.overallConversion}</span>
              </span>
              <span className="inline-flex items-baseline gap-x-2">
                <span
                  className={`font-mono font-semibold leading-7 text-muted-foreground ${props.narrow ? "text-sm" : "text-lg"}`}
                >
                  {numberFormat(locale, convertedProgressions)}/
                  {numberFormat(locale, totalProgressions)}
                </span>
                <span>{labels.converted}</span>
              </span>
            </div>
          )}
        </AutoTransition>
        {hasComparison ? (
          <AutoTransition
            initial={false}
            transitionKey={
              comparisonLoading
                ? "comparison-loading"
                : String(overallComparisonChange)
            }
            duration={0.18}
            type="fade"
            presenceMode="wait"
            className="mt-1 min-h-4"
          >
            {comparisonLoading ? (
              <Skeleton key="comparison-loading" className="h-4 w-20" />
            ) : (
              <FunnelChangeRateInline
                key="comparison-ready"
                value={overallComparisonChange}
                locale={locale}
              />
            )}
          </AutoTransition>
        ) : null}
      </AutoResizer>
      {currentSteps.map((step, index) => {
        const currentMetrics = step.metrics;
        const comparisonMetrics = comparisonSteps?.find(
          (comparisonStep) => comparisonStep.id === step.id,
        )?.metrics;
        const rate = currentMetrics?.conversionRate ?? 0;
        const barRate = Math.max(0, Math.min(1, rate));
        const comparisonRate = comparisonMetrics?.conversionRate ?? 0;
        const comparisonBarRate = Math.max(0, Math.min(1, comparisonRate));
        const dropOffRate = Math.max(
          0,
          Math.min(1, currentMetrics?.dropOffRate ?? 0),
        );
        const dropOffLabel =
          index === 0 ? "—" : `-${percentFormat(locale, dropOffRate)}`;
        const comparisonHasStep = Boolean(comparisonMetrics);

        return (
          <div
            key={step.id}
            data-canvas-tip={props.tipped ? index : undefined}
            className="min-w-0 space-y-2"
          >
            <div
              className={
                props.narrow
                  ? "min-w-0 text-sm"
                  : "grid min-w-0 grid-cols-[2rem_minmax(0,1fr)] items-start gap-x-2 text-sm"
              }
            >
              {props.narrow ? null : (
                <span className="flex h-full items-center justify-center pt-0.5 font-mono text-2xl font-semibold leading-none tracking-tight text-muted-foreground tabular-nums">
                  {numberFormat(locale, index + 1)}
                </span>
              )}
              <div className="min-w-0 space-y-2">
                <div className="flex min-w-0 items-start gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {props.narrow ? (
                      <span className="shrink-0 font-mono text-xs font-semibold text-muted-foreground tabular-nums">
                        {numberFormat(locale, index + 1)}
                      </span>
                    ) : null}
                    <AutoTransition
                      initial={false}
                      transitionKey={loading ? "loading" : step.id}
                      duration={0.18}
                      type="fade"
                      presenceMode="wait"
                      className="h-5 min-w-0 flex-1"
                    >
                      {loading ? (
                        <Skeleton
                          key="loading"
                          className="h-5 w-[min(22rem,72%)]"
                        />
                      ) : (
                        <span
                          key="ready"
                          className="block min-w-0 truncate font-medium"
                        >
                          {(props.narrow &&
                            (step as FunnelVisualizationReadyStep)
                              .shortLabel) ||
                            step.label}
                        </span>
                      )}
                    </AutoTransition>
                  </div>
                  <AutoTransition
                    initial={false}
                    transitionKey={loading ? "loading" : rate}
                    duration={0.18}
                    type="fade"
                    presenceMode="wait"
                    className="h-5 shrink-0"
                  >
                    {loading ? (
                      <Skeleton key="loading" className="h-5 w-16" />
                    ) : (
                      <span
                        key="ready"
                        className="shrink-0 pt-0.5 font-mono text-xs font-medium text-muted-foreground"
                      >
                        {dropOffLabel}
                      </span>
                    )}
                  </AutoTransition>
                </div>
                <div className={hasComparison ? "space-y-1" : undefined}>
                  <FunnelStepBar
                    loading={loading}
                    rate={rate}
                    barRate={barRate}
                    labelText={percentFormat(locale, barRate)}
                  />
                  {hasComparison ? (
                    <AutoTransition
                      initial={false}
                      transitionKey={
                        comparisonLoading
                          ? "comparison-loading"
                          : String(comparisonRate)
                      }
                      duration={0.18}
                      type="fade"
                      presenceMode="wait"
                      className="relative h-1 overflow-hidden bg-muted"
                    >
                      {comparisonLoading ? (
                        <Skeleton
                          key="comparison-loading"
                          className="h-full w-full rounded-none"
                        />
                      ) : !comparisonHasStep ? (
                        <div
                          key="comparison-empty"
                          className="h-full w-0"
                          aria-hidden="true"
                        />
                      ) : (
                        <div
                          key="comparison-ready"
                          className="h-full bg-data-comparison/80 transition-[width] motion-reduce:transition-none"
                          style={{
                            width:
                              comparisonBarRate <= 0
                                ? "0%"
                                : `${Math.max(2, comparisonBarRate * 100)}%`,
                          }}
                        />
                      )}
                    </AutoTransition>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export interface FittedFunnelLabels {
  readonly conversion: string;
  readonly dropOff: string;
  readonly previous: string;
  readonly change: string;
  /** A row standing for steps left out, with `{count}`. */
  readonly hidden: string;
}

/** Heights in pixels of the full layout's parts, to know whether it fits. */
const FULL = { header: 28, change: 20, step: 44, comparison: 8, gap: 16 };
/** A compact row with its gap, and the one-line header above the rows. */
const ROW = 24;
const HEADER = 28;
/** Narrower than this, the full header wraps to a second line. */
const WRAP_WIDTH = 300;

/**
 * The steps to list when not all fit: the first, the last and those losing the
 * most, with each run left out taking a row of its own.
 */
export function fittedFunnelSteps(
  dropOffs: readonly number[],
  rows: number,
): (number | { readonly hidden: number })[] {
  const count = dropOffs.length;
  if (count <= rows) return dropOffs.map((_, index) => index);
  const chosen = new Set([0, count - 1]);
  const list = () => {
    const out: (number | { hidden: number })[] = [];
    let last = -1;
    for (const index of [...chosen].sort((a, b) => a - b)) {
      if (index > last + 1) out.push({ hidden: index - last - 1 });
      out.push(index);
      last = index;
    }
    return out;
  };
  // Too short even to say what is left out: the two ends alone.
  if (list().length > rows) return [0, count - 1];
  const ranked = dropOffs
    .map((_, index) => index)
    .sort((a, b) => dropOffs[b]! - dropOffs[a]!);
  for (const index of ranked) {
    if (chosen.has(index)) continue;
    chosen.add(index);
    if (list().length > rows) chosen.delete(index);
  }
  return list();
}

/**
 * A funnel that fits its container without scrolling: the full layout when
 * there is room, otherwise one row per step, folding steps if even those do
 * not fit. `expanded` always shows the full layout and scrolls.
 */
export function FittedFunnelVisualization({
  expanded,
  tipLabels,
  ...props
}: Extract<FunnelVisualizationProps, { state: "ready" }> & {
  readonly expanded?: boolean;
  readonly tipLabels: FittedFunnelLabels;
}) {
  const { ref, box } = useSvgBox({ width: 400, height: 2000 });
  const { steps, summary, locale, labels, comparison } = props;
  const before = comparison?.state === "ready" ? comparison : undefined;
  const previous = new Map(
    before?.steps.map((step) => [step.id, step.metrics]),
  );
  const count = steps.length;
  const fullHeight =
    FULL.header +
    (box.width < WRAP_WIDTH ? FULL.header : 0) +
    (comparison ? FULL.change : 0) +
    count * (FULL.step + FULL.gap + (comparison ? FULL.comparison : 0));
  const full = expanded || fullHeight <= box.height;
  const percent = (value: number) => percentFormat(locale, value);
  const tips = steps.map((step, index) => {
    const now = step.metrics;
    const was = previous.get(step.id);
    const difference = rateDifference(now?.conversionRate, was?.conversionRate);
    return {
      title: `${index + 1}. ${step.label}`,
      rows: [
        {
          label: tipLabels.conversion,
          value: percent(now?.conversionRate ?? 0),
          color: "var(--primary)",
        },
        ...(comparison
          ? [
              {
                label: tipLabels.previous,
                value: was ? percent(was.conversionRate) : "—",
                color: "var(--data-comparison)",
              },
              ...(difference === null
                ? []
                : [
                    {
                      label: tipLabels.change,
                      value: signedPercentFormat(locale, difference),
                      tone:
                        difference >= 0
                          ? ("positive" as const)
                          : ("negative" as const),
                    },
                  ]),
            ]
          : []),
        ...(index
          ? [
              {
                label: tipLabels.dropOff,
                value: percent(now?.dropOffRate ?? 0),
              },
            ]
          : []),
      ],
    };
  });
  // The header takes one row's worth above the steps.
  const rows = Math.max(2, Math.floor((box.height - HEADER) / ROW));
  const listed = full
    ? []
    : fittedFunnelSteps(
        steps.map((step, index) =>
          index ? (step.metrics?.dropOffRate ?? 0) : 0,
        ),
        rows,
      );
  const overall = before
    ? rateDifference(
        summary?.overallConversionRate,
        before.summary?.overallConversionRate,
      )
    : null;

  return (
    <SvgTooltipLayer tips={tips} className="h-full min-h-0">
      <div
        ref={ref}
        data-funnel-density={full ? "full" : "compact"}
        className={
          "absolute inset-0 " + (expanded ? "overflow-auto" : "overflow-hidden")
        }
      >
        {full ? (
          <FunnelVisualization
            {...props}
            change="difference"
            tipped
            narrow={box.width < WRAP_WIDTH}
          />
        ) : (
          <div className="min-w-0">
            {summary ? (
              <div className="flex h-7 min-w-0 items-baseline gap-2 overflow-hidden whitespace-nowrap text-xs text-muted-foreground">
                <span className="font-mono text-base font-semibold text-foreground">
                  {percent(summary.overallConversionRate)}
                </span>
                <span className="truncate">{labels.overallConversion}</span>
                <FunnelChangeRateInline value={overall} locale={locale} />
              </div>
            ) : null}
            <div className="space-y-1">
              {listed.map((entry) => {
                if (typeof entry !== "number")
                  return (
                    <div
                      key={`hidden:${entry.hidden}`}
                      className="h-5 pl-7 text-xs leading-5 text-muted-foreground"
                    >
                      {tipLabels.hidden.replace(
                        "{count}",
                        String(entry.hidden),
                      )}
                    </div>
                  );
                const step = steps[entry]!;
                const rate = step.metrics?.conversionRate ?? 0;
                const was = previous.get(step.id)?.conversionRate;
                const width = (value: number) =>
                  `${Math.max(0, Math.min(1, value)) * 100}%`;
                return (
                  <div
                    key={step.id}
                    data-canvas-tip={entry}
                    className="grid h-5 min-w-0 grid-cols-[1.25rem_minmax(0,1fr)_3rem] items-center gap-x-2 text-xs"
                  >
                    <span className="text-center font-mono font-semibold text-muted-foreground">
                      {entry + 1}
                    </span>
                    <div className="relative h-5 min-w-0 overflow-hidden bg-muted">
                      <div
                        className="absolute inset-y-0 left-0 bg-primary/25"
                        style={{ width: width(rate) }}
                      />
                      {was === undefined ? null : (
                        <div
                          data-canvas-reference
                          className="absolute bottom-0 left-0 h-0.5 bg-data-comparison"
                          style={{ width: width(was) }}
                        />
                      )}
                      <span className="relative block truncate px-1.5 leading-5">
                        {step.label}
                      </span>
                    </div>
                    <span className="text-right font-mono tabular-nums">
                      {percent(rate)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </SvgTooltipLayer>
  );
}

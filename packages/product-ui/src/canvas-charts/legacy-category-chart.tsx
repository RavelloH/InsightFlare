import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ChartContainer } from "@insightflare/ui/chart";
import { PolarAngleAxis, PolarGrid, Radar, RadarChart } from "recharts";

import { ChartLegend, type ChartLegendItem } from "../charts/chart-chrome";
import { MAX_NAMED_SLICES, SINGLE_SERIES_COLOR } from "../charts/chart-palette";
import { DonutChart } from "../charts/donut-chart";
import { HoverHint } from "../charts/hover-hint";
import type { ChartLocale } from "../charts/types";
import { cn } from "../utils/cn";
import { CanvasChartEmpty, type CanvasChartSelect } from "./plot-kit";

/**
 * The renderings of dashboards migrated from the V1 config (category bars,
 * ratio bar / share ring and radar). They must keep looking exactly as V1
 * did, so their markup is frozen. Props only: the app resolves slices,
 * labels, colours and number formats.
 *
 * Unstable: the canvas-charts entry point is not covered by semver yet.
 */

/** A category row's label: text, leading icon or a richer node. */
export interface CanvasLegacyLabel {
  readonly label: string;
  readonly icon: ReactNode;
  /** Paths, hosts and event names read better in the mono face. */
  readonly mono: boolean;
  /** A richer label drawn in place of `label` and `icon`. */
  readonly node?: ReactNode;
}

function LegacyCategoryLabel({
  presentation,
  className,
}: {
  readonly presentation: CanvasLegacyLabel;
  readonly className?: string;
}) {
  if (presentation.node) {
    return (
      <HoverHint content={presentation.label} whenTruncated>
        <span className={cn("block min-w-0 overflow-hidden", className)}>
          {presentation.node}
        </span>
      </HoverHint>
    );
  }
  return (
    <span className={cn("flex min-w-0 items-center gap-2", className)}>
      {presentation.icon ? (
        <span className="inline-flex size-4 shrink-0 items-center justify-center">
          {presentation.icon}
        </span>
      ) : null}
      <span
        className={cn("min-w-0 truncate", presentation.mono && "font-mono")}
      >
        {presentation.label}
      </span>
    </span>
  );
}

/**
 * How many fixed-height rows fit in the measured element. Rows keep the
 * analysis tables' height at every card size and column count instead of
 * stretching to fill (or overflowing) the square cells.
 */
function useFitCount<T extends HTMLElement>(
  rowHeight: number,
  fallback: number,
  max = 50,
) {
  const [element, setElement] = useState<T | null>(null);
  const [count, setCount] = useState(fallback);
  const latest = useRef({ rowHeight, max });
  latest.current = { rowHeight, max };
  const ref = useCallback((node: T | null) => setElement(node), []);

  useLayoutEffect(() => {
    if (!element) return;
    const update = (height: number) => {
      const { rowHeight: row, max: limit } = latest.current;
      if (height <= 0) return;
      setCount(Math.max(1, Math.min(limit, Math.floor(height / row))));
    };
    update(element.getBoundingClientRect().height);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) update(entry.contentRect.height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  return [ref, count] as const;
}

export type CanvasLegacyCardSize = "cube" | "fat" | "tall" | "bigCube";

const RATIO_NAMED = { cube: 3, fat: 3, tall: 8, bigCube: 8 } as const;

export interface CanvasLegacyShareSlice {
  readonly key: string;
  readonly value: number;
  readonly share: number;
  readonly color: string;
  /** The "other" / unlisted remainder: not selectable. */
  readonly synthetic?: boolean;
  readonly presentation: CanvasLegacyLabel;
  /** The count and the share, already formatted. */
  readonly valueText: string;
  readonly shareText: string;
  /** Picking the slice filters by this token; undefined filters nothing. */
  readonly select?: unknown;
}

export interface CanvasLegacyShareChartProps {
  /** Ratio bar (a segmented bar with a ranked legend) or the share ring. */
  readonly ratio: boolean;
  readonly size: CanvasLegacyCardSize;
  readonly focus?: boolean;
  readonly locale: ChartLocale;
  /** The slices when this many are named (the rest fold into "other"). */
  readonly slices: (named: number) => readonly CanvasLegacyShareSlice[];
  /** The ring's tooltip unit. */
  readonly valueLabel: string;
  /** The line shown when there is nothing to draw. */
  readonly empty: string;
  readonly onSelect?: CanvasChartSelect;
}

export function CanvasLegacyShareChart({
  ratio,
  size,
  focus,
  locale,
  slices: slicesFor,
  valueLabel,
  empty,
  onSelect,
}: CanvasLegacyShareChartProps) {
  const [highlight, setHighlight] = useState<string | null>(null);
  const [legendRef, fit] = useFitCount<HTMLUListElement>(
    28,
    RATIO_NAMED[size] + 1,
  );
  const named = ratio
    ? Math.max(1, Math.min(RATIO_NAMED[size], MAX_NAMED_SLICES, fit - 1))
    : MAX_NAMED_SLICES;
  const slices = useMemo(() => slicesFor(named), [slicesFor, named]);
  const chartData = useMemo(
    () => slices.map((item) => ({ ...item, label: item.presentation.label })),
    [slices],
  );

  if (!slices.length) return <CanvasChartEmpty text={empty} />;

  const centered = slices.find(({ key }) => key === highlight) ?? slices[0];
  const ring = (
    <DonutChart
      data={chartData}
      locale={locale}
      valueLabel={valueLabel}
      innerRadius="68%"
      outerRadius="96%"
      highlightedKey={highlight}
      onHighlightChange={setHighlight}
      className="aspect-square h-full w-full"
    />
  );
  const legend = (
    <ul
      ref={ratio ? legendRef : undefined}
      className={
        ratio
          ? "min-h-0 flex-1 overflow-hidden text-xs"
          : "min-w-0 flex-1 self-center text-xs"
      }
    >
      {slices.map((slice) => {
        const selected = onSelect && slice.select !== undefined;
        const content = (
          <>
            <span
              className="size-2 shrink-0"
              style={{ background: slice.color }}
            />
            <LegacyCategoryLabel
              presentation={slice.presentation}
              className="flex-1"
            />
            {ratio ? (
              <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                {slice.valueText}
              </span>
            ) : null}
            <span
              className={
                ratio
                  ? "w-12 shrink-0 text-right font-mono font-medium tabular-nums"
                  : "shrink-0 font-mono tabular-nums text-muted-foreground"
              }
            >
              {slice.shareText}
            </span>
          </>
        );
        const className = "flex h-7 w-full items-center gap-2 px-1 text-start";
        return (
          <li
            key={slice.key}
            data-canvas-legacy-other={slice.synthetic || undefined}
            onMouseEnter={ratio ? undefined : () => setHighlight(slice.key)}
            onMouseLeave={ratio ? undefined : () => setHighlight(null)}
            className={cn(
              "transition-opacity",
              !ratio && highlight && highlight !== slice.key && "opacity-50",
            )}
          >
            {selected ? (
              <button
                type="button"
                className={className}
                onClick={() => onSelect?.(slice.select)}
              >
                {content}
              </button>
            ) : (
              <div className={className}>{content}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
  if (ratio) {
    return (
      <div className="flex h-full min-h-0 flex-col gap-3 px-4 pb-3">
        <div className="flex h-5 w-full shrink-0 gap-px overflow-hidden">
          {slices.map((slice) => (
            <HoverHint
              key={slice.key}
              content={slice.presentation.label + ": " + slice.shareText}
            >
              <div
                data-canvas-mark="legacy-ratio-segment"
                className="h-full transition-[width] duration-300 ease-out motion-reduce:transition-none"
                style={{
                  width: slice.share * 100 + "%",
                  background: slice.color,
                }}
              />
            </HoverHint>
          ))}
        </div>
        {legend}
      </div>
    );
  }
  if (size === "cube" && !focus) {
    return (
      <div
        className="flex h-full min-h-0 items-center justify-center px-4 pb-4"
        style={{ containerType: "size" }}
      >
        <div
          className="relative aspect-square"
          style={{ width: "min(100cqw, 100cqh)" }}
        >
          {ring}
          {centered ? (
            <div className="pointer-events-none absolute inset-[22%] flex flex-col items-center justify-center gap-0.5 text-center">
              <span className="line-clamp-2 max-w-full break-words text-[11px] leading-tight text-muted-foreground">
                {centered.presentation.label}
              </span>
              <span className="font-mono text-sm font-semibold tabular-nums">
                {centered.shareText}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex h-full min-h-0 gap-4 px-4 pb-4",
        size === "tall" ? "flex-col" : "items-center",
      )}
      style={{ containerType: "size" }}
    >
      <div
        className="aspect-square shrink-0 self-center"
        style={{
          width: size === "tall" ? "min(100cqw, 55cqh)" : "min(48cqw, 100cqh)",
        }}
      >
        {ring}
      </div>
      {legend}
    </div>
  );
}

export interface CanvasLegacyBarRow {
  readonly key: string;
  readonly presentation: CanvasLegacyLabel;
  /** One value per series; null where the series has no row. */
  readonly values: readonly (number | null)[];
  /** The values as shown (a dash for a missing one). */
  readonly valueTexts: readonly string[];
  /** Picking the row filters by this token; undefined filters nothing. */
  readonly select?: unknown;
}

export interface CanvasLegacyCategoryBarChartProps {
  readonly rows: readonly CanvasLegacyBarRow[];
  /** One key and colour per series. */
  readonly series: readonly { readonly key: string; readonly color: string }[];
  /** The bottom legend naming the colours (several series only). */
  readonly legend: readonly ChartLegendItem[];
  readonly onSelect?: CanvasChartSelect;
}

export function CanvasLegacyCategoryBarChart({
  rows,
  series,
  legend,
  onSelect,
}: CanvasLegacyCategoryBarChartProps) {
  const max = Math.max(
    1,
    ...rows.flatMap(({ values }) => values.map((value) => value ?? 0)),
  );
  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden pb-3"
      data-canvas-orientation="horizontal"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden px-4">
        {rows.map((row) => (
          <div key={row.key} className="min-h-0 flex-1 space-y-1">
            {onSelect && row.select !== undefined ? (
              <button
                type="button"
                className="flex w-full cursor-pointer gap-2 text-start text-xs hover:text-foreground"
                onClick={() => onSelect(row.select)}
              >
                <LegacyCategoryLabel presentation={row.presentation} />
              </button>
            ) : (
              <div className="text-xs">
                <LegacyCategoryLabel presentation={row.presentation} />
              </div>
            )}
            {row.values.map((value, index) => (
              <div
                key={series[index]?.key ?? index}
                className="flex items-center gap-2"
              >
                <div className="h-2 min-w-0 flex-1 bg-muted/60">
                  {value !== null ? (
                    <div
                      data-canvas-mark="legacy-category-bar"
                      className="h-full transition-[width] duration-300 ease-out motion-reduce:transition-none"
                      style={{
                        width: (value / max) * 100 + "%",
                        background: series[index]?.color,
                      }}
                    />
                  ) : null}
                </div>
                <span
                  className="w-16 shrink-0 text-right font-mono text-xs tabular-nums"
                  data-value-state={value === null ? "missing" : "value"}
                >
                  {row.valueTexts[index]}
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>
      {/* Every chart names its colours in the same bottom legend. */}
      {legend.length ? <ChartLegend items={legend} /> : null}
    </div>
  );
}

export interface CanvasLegacyRadarChartProps {
  readonly rows: readonly { readonly label: string; readonly value: number }[];
  /** The point count for screen readers, already formatted. */
  readonly summary: string;
}

export function CanvasLegacyRadarChart({
  rows,
  summary,
}: CanvasLegacyRadarChartProps) {
  return (
    <>
      <ChartContainer
        config={{}}
        className="aspect-auto h-full min-h-0 w-full px-2 pb-3"
      >
        <RadarChart data={[...rows]} outerRadius="68%">
          <PolarGrid stroke="var(--color-border)" />
          <PolarAngleAxis
            dataKey="label"
            tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }}
          />
          <Radar
            dataKey="value"
            stroke={SINGLE_SERIES_COLOR}
            strokeWidth={1.5}
            fill={SINGLE_SERIES_COLOR}
            fillOpacity={0.2}
            isAnimationActive={false}
          />
        </RadarChart>
      </ChartContainer>
      <span className="sr-only">{summary}</span>
    </>
  );
}

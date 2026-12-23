import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ChartFloatingTooltip } from "@insightflare/ui/chart";

import {
  CHART_GRID,
  CHART_TICK,
  CHART_TOOLTIP_BOX_CLASS,
  ChartLegend,
  type ChartLegendItem,
  chartTooltipValueClass,
  type ChartValueTone,
} from "./chart-chrome";
import { continuousColor } from "./chart-palette";

const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * V1 chart language for the hand-drawn SVG scenes (scatter, matrix, hierarchy
 * and friends), mirroring time-series-card.tsx and the analysis cards: 11px
 * muted ticks, dashed value grid, the bordered tooltip box and 8x8 legend
 * squares. Ticks and grid come from the shared Recharts chrome so both
 * renderers stay in step.
 */
export const SVG_AXIS_FONT: number = CHART_TICK.fontSize;
export const SVG_AXIS_FILL = CHART_TICK.fill;
export const SVG_GRID_STROKE = CHART_GRID.stroke;
export const SVG_GRID_DASH = CHART_GRID.strokeDasharray;
export const SVG_MARK_GAP = "var(--color-background)";
export const SVG_TOOLTIP_CLASS = `pointer-events-none absolute z-10 ${CHART_TOOLTIP_BOX_CLASS}`;
export const SVG_LEGEND_CLASS =
  "flex shrink-0 flex-wrap justify-center gap-x-4 gap-y-1 px-2 pt-1 text-xs text-muted-foreground";

/** V1 heatmap ramp: the trend green mixed over the muted surface. */
export function svgHeatColor(fraction: number): string {
  return continuousColor(fraction);
}

/**
 * Rendered width of 11px UI text: the app's monospaced font advances each
 * glyph 0.6em; CJK glyphs are full width.
 */
export function svgTextWidth(text: string, size = SVG_AXIS_FONT): number {
  let width = 0;
  for (const char of text)
    width +=
      /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(
        char,
      )
        ? size
        : size * 0.6;
  return width;
}

/** Shortens a label to a pixel budget, keeping the full text for a title. */
export function svgFit(text: string, budget: number): string {
  if (svgTextWidth(text) <= budget) return text;
  let out = "";
  for (const char of text) {
    if (svgTextWidth(out + char + "\u2026") > budget) break;
    out += char;
  }
  return out ? out + "\u2026" : text.slice(0, 1) + "\u2026";
}

/** Evenly thins tick labels so neighbours never overlap. */
export function svgThin<T extends { readonly text: string }>(
  ticks: readonly T[],
  span: number,
  horizontal: boolean,
): T[] {
  if (ticks.length < 3) return [...ticks];
  const slot = horizontal
    ? Math.max(...ticks.map(({ text }) => svgTextWidth(text))) + 10
    : SVG_AXIS_FONT + 6;
  const room = Math.max(2, Math.floor(span / slot) + 1);
  if (ticks.length <= room) return [...ticks];
  const stride = Math.ceil(ticks.length / room);
  return ticks.filter((_, index) => index % stride === 0);
}

/** Nice round ticks covering a numeric domain (d3-style 1/2/5 steps). */
export function svgNiceTicks(
  domain: readonly [number, number],
  count: number,
): { readonly domain: readonly [number, number]; readonly values: number[] } {
  const [lo, hi] = domain;
  if (!(hi > lo) || !Number.isFinite(lo) || !Number.isFinite(hi))
    return { domain, values: [lo, hi] };
  const raw = (hi - lo) / Math.max(1, count);
  const power = 10 ** Math.floor(Math.log10(raw));
  const error = raw / power;
  const step =
    power * (error >= 7.5 ? 10 : error >= 3.5 ? 5 : error >= 1.5 ? 2 : 1);
  const start = Math.floor(lo / step + 1e-9) * step;
  const stop = Math.ceil(hi / step - 1e-9) * step;
  const values: number[] = [];
  for (let at = start; at <= stop + step / 2; at += step)
    values.push(Math.abs(at) < step / 1e6 ? 0 : Number(at.toPrecision(12)));
  return { domain: [start, stop], values };
}

/** Measures the plot box; falls back to the design size before layout and in SSR. */
export function useSvgBox(fallback: { width: number; height: number }) {
  const [box, setBox] = useState<{ width: number; height: number } | null>(
    null,
  );
  const node = useRef<HTMLDivElement | null>(null);
  // Before paint, so a plot is never shown at its design size first.
  useIsomorphicLayoutEffect(() => {
    const element = node.current;
    if (!element) return;
    const measure = (contentWidth: number, contentHeight: number) => {
      const width = Math.round(contentWidth);
      const height = Math.round(contentHeight);
      if (width > 40 && height > 40)
        setBox((current) =>
          current?.width === width && current.height === height
            ? current
            : { width, height },
        );
    };
    const style = getComputedStyle(element);
    const px = (value: string) => Number.parseFloat(value) || 0;
    measure(
      element.clientWidth - px(style.paddingLeft) - px(style.paddingRight),
      element.clientHeight - px(style.paddingTop) - px(style.paddingBottom),
    );
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) measure(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref: node, box: box ?? fallback, measured: box !== null };
}

/** V1 respects reduced motion; the scenes fade in over the 280ms chart beat. */
export function useSvgMotion(): boolean {
  const [motion, setMotion] = useState(false);
  useEffect(() => {
    const query =
      typeof window !== "undefined" && window.matchMedia
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    setMotion(!query?.matches);
  }, []);
  return motion;
}

export function SvgFadeIn({ active }: { readonly active: boolean }) {
  return active ? (
    <animate
      attributeName="opacity"
      from="0"
      to="1"
      dur="0.28s"
      fill="freeze"
    />
  ) : null;
}

export interface SvgTip {
  readonly title: string;
  readonly rows: readonly {
    readonly label: string;
    readonly value: string;
    readonly color?: string;
    readonly tone?: ChartValueTone;
  }[];
}

/** Turns an accessible "a · b · c" description into the V1 tooltip shape. */
export function svgTipFromText(text: string, color?: string): SvgTip {
  const [title = "", ...rest] = text.split(/ · |; /);
  return {
    title,
    rows: rest.map((part) => {
      const at = part.indexOf(": ");
      return at > 0
        ? { label: part.slice(0, at), value: part.slice(at + 2), color }
        : { label: "", value: part, color };
    }),
  };
}

export function SvgTooltipBox({ tip }: { readonly tip: SvgTip }) {
  return (
    <>
      {tip.title ? <div className="font-medium">{tip.title}</div> : null}
      {tip.rows.length ? (
        <div className="grid gap-1.5">
          {tip.rows.map((row, index) => (
            <div key={index} className="flex w-full items-center gap-2">
              {row.color ? (
                <span
                  aria-hidden="true"
                  className="inline-block size-[0.833em] shrink-0 rounded-none"
                  style={{ background: row.color }}
                />
              ) : null}
              <div className="flex min-w-0 flex-1 items-center justify-between gap-3 leading-none">
                <span className="truncate text-muted-foreground">
                  {row.label}
                </span>
                <span className={chartTooltipValueClass(row.tone)}>
                  {row.value}
                </span>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

/**
 * Hover layer shared by the SVG scenes: any descendant carrying
 * data-canvas-tip="<index>" shows tips[index] in the V1 tooltip box. Marks
 * keep their own aria-label, so this adds nothing for assistive technology.
 */
export function SvgTooltipLayer({
  tips,
  className,
  children,
}: {
  readonly tips: readonly (SvgTip | undefined)[];
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const [hover, setHover] = useState<{
    index: number;
    x: number;
    y: number;
    width: number;
    client: { x: number; y: number; frame: string };
  } | null>(null);
  const move = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const target =
      event.target instanceof Element
        ? event.target.closest("[data-canvas-tip]")
        : null;
    const index = Number(target?.getAttribute("data-canvas-tip"));
    if (!target || !Number.isInteger(index)) {
      setHover(null);
      return;
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    setHover({
      index,
      x: event.clientX - bounds.left,
      y: event.clientY - bounds.top,
      width: bounds.width,
      client: {
        x: event.clientX,
        y: event.clientY,
        frame: `${bounds.left},${bounds.top}`,
      },
    });
  }, []);
  const tip = hover ? tips[hover.index] : undefined;
  return (
    <div
      className={"relative " + (className ?? "")}
      onPointerMove={move}
      onPointerLeave={() => setHover(null)}
    >
      {children}
      <ChartFloatingTooltip
        open={Boolean(hover && tip)}
        point={() => hover?.client ?? null}
        fallback={
          hover && tip ? (
            <div
              role="presentation"
              className={SVG_TOOLTIP_CLASS}
              style={{
                top: Math.max(0, hover.y + 12),
                ...(hover.x > hover.width / 2
                  ? { right: Math.max(0, hover.width - hover.x + 12) }
                  : { left: hover.x + 12 }),
              }}
            >
              <SvgTooltipBox tip={tip} />
            </div>
          ) : null
        }
      >
        {tip ? (
          <div role="presentation" className={CHART_TOOLTIP_BOX_CLASS}>
            <SvgTooltipBox tip={tip} />
          </div>
        ) : null}
      </ChartFloatingTooltip>
    </div>
  );
}

/** A legend entry of an SVG chart, drawn by {@link ChartLegend}. */
export type SvgLegendItem = ChartLegendItem;

export function SvgLegend({
  items,
  more,
  attributes,
  trailing,
}: {
  readonly items: readonly SvgLegendItem[];
  /** Count of items left out, shown as "+N". */
  readonly more?: number;
  readonly attributes?: Readonly<Record<string, string>>;
  /** A note at the legend row's right end. */
  readonly trailing?: ReactNode;
}) {
  return (
    <ChartLegend
      items={items}
      more={more}
      attributes={attributes}
      trailing={trailing}
    />
  );
}

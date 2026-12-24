import * as React from "react";
import {
  Legend,
  type LegendProps,
  ResponsiveContainer,
  Tooltip,
} from "recharts";

import { cn } from "../../lib/utils";
import { LayerManagerContext } from "./layer/layer-context";
import { LayerPortal } from "./layer/layer-portal";

// Format: { THEME_NAME: CSS_SELECTOR }
const THEMES = { light: "", dark: ".dark" } as const;
// Resize the chart once after the sidebar's layout motion has settled.
const CHART_RESIZE_DEBOUNCE_MS = 600;

export type ChartConfig = {
  [k in string]: {
    label?: React.ReactNode;
    icon?: React.ComponentType<{ className?: string }>;
  } & (
    | { color?: string; theme?: never }
    | { color?: never; theme: Record<keyof typeof THEMES, string> }
  );
};

type ChartContextProps = {
  config: ChartConfig;
};

const EMPTY_CHART_CONFIG: ChartConfig = {};

const ChartContext = React.createContext<ChartContextProps | null>(null);

function useChart() {
  const context = React.useContext(ChartContext);

  if (!context) {
    throw new Error("useChart must be used within a <ChartContainer />");
  }

  return context;
}

function useChartConfig(): ChartConfig {
  return useChart().config;
}

/**
 * A viewport position a floating tooltip opens beside; `frame` says where the
 * chart was then.
 */
type ChartTooltipPoint = () => { x: number; y: number; frame: string } | null;

function placePanel(panel: HTMLDivElement, point: ChartTooltipPoint) {
  const at = point();
  if (!at) return;
  const { offsetWidth: width, offsetHeight: height } = panel;
  // Beside the point, on its other side where the window would cut it off.
  const x =
    at.x + 10 + width > window.innerWidth - 8 ? at.x - 10 - width : at.x + 10;
  const y =
    at.y + 10 + height > window.innerHeight - 8
      ? at.y - 10 - height
      : at.y + 10;
  // It glides between points as Recharts does, but opens where it belongs: the
  // first time, and after the chart has scrolled away from where it was.
  panel.style.transition =
    panel.dataset.frame === at.frame ? "transform 400ms ease" : "";
  panel.style.transform = `translate(${Math.max(8, x)}px, ${Math.max(8, y)}px)`;
  panel.dataset.frame = at.frame;
}

// A closed panel stays a moment, in step with the highlight of its chart.
function concealPanel(panel: HTMLDivElement | null) {
  if (panel)
    panel.style.transition = "transform 400ms ease, visibility 0s 120ms";
}

// Keeps what it last showed while the panel is closing.
const HeldContent = React.memo(
  function HeldContent({
    children,
  }: {
    open: boolean;
    children: React.ReactNode;
  }) {
    return children;
  },
  (_, next) => !next.open,
);

/**
 * A chart tooltip drawn on the page, where the card around the chart cannot
 * clip it. Without a layer manager, `fallback` renders in place instead.
 */
function ChartFloatingTooltip({
  children,
  point,
  open = true,
  fallback = children,
  chartId,
}: {
  children: React.ReactNode;
  point: ChartTooltipPoint;
  open?: boolean;
  fallback?: React.ReactNode;
  /** Carries the chart's scoped series colours to the panel. */
  chartId?: string;
}) {
  const layered = React.useContext(LayerManagerContext) !== null;
  const [opened, setOpened] = React.useState(false);
  if (open && !opened) setOpened(true);
  const place = React.useCallback(
    (panel: HTMLDivElement | null) => {
      if (panel) placePanel(panel, point);
    },
    [point],
  );
  if (!layered) return open ? fallback : null;
  // Once shown it is only hidden, so crossing a gap between two marks keeps the
  // place it glides from.
  if (!opened) return null;
  return (
    <LayerPortal>
      <div
        ref={open ? place : concealPanel}
        data-chart={chartId}
        className="pointer-events-none fixed top-0 left-0 w-max text-xs"
        style={{ visibility: open ? "visible" : "hidden" }}
      >
        <HeldContent open={open}>{children}</HeldContent>
      </div>
    </LayerPortal>
  );
}

// Recharts passes the tooltip's own `content` prop to the element it renders,
// so the wrapped content needs another name.
function FloatedContent({
  original,
  chartId,
  chartRef,
  ...tip
}: {
  original: React.ComponentProps<typeof Tooltip>["content"];
  chartId: string;
  chartRef: React.RefObject<HTMLDivElement | null>;
  active?: boolean;
  coordinate?: { x?: number; y?: number };
}) {
  const node = !tip.active
    ? null
    : React.isValidElement(original)
      ? React.cloneElement(original, tip)
      : typeof original === "function"
        ? React.createElement(original, tip as never)
        : null;
  // Recharts gives the data point the tooltip belongs to, within the chart.
  const point = () => {
    const box = chartRef.current
      ?.querySelector(".recharts-wrapper")
      ?.getBoundingClientRect();
    const { x = 0, y = 0 } = tip.coordinate ?? {};
    return box
      ? { x: box.left + x, y: box.top + y, frame: `${box.left},${box.top}` }
      : null;
  };
  return (
    <ChartFloatingTooltip chartId={chartId} point={point} open={tip.active}>
      {node}
    </ChartFloatingTooltip>
  );
}

/** Hands the content of each Recharts tooltip in the chart to the page layer. */
function floatTooltips(
  chart: React.ReactElement,
  chartId: string,
  chartRef: React.RefObject<HTMLDivElement | null>,
) {
  const { children } = chart.props as { children?: React.ReactNode };
  return React.cloneElement(
    chart as React.ReactElement<object>,
    {
      children: React.Children.map(children, (child) =>
        React.isValidElement<React.ComponentProps<typeof Tooltip>>(child) &&
        child.type === Tooltip &&
        child.props.content
          ? React.cloneElement(child, {
              content: (
                <FloatedContent
                  original={child.props.content}
                  chartId={chartId}
                  chartRef={chartRef}
                />
              ),
            })
          : child,
      ),
    } as object,
  );
}

export type ChartContainerProps = Omit<
  React.ComponentProps<"div">,
  "onResize"
> & {
  /**
   * Defines the series exposed to shared tooltip and legend components.
   * Omit it for charts that only use explicit visual properties.
   */
  config?: ChartConfig;
  children: React.ComponentProps<typeof ResponsiveContainer>["children"];
  /** Called after Recharts measures the responsive chart surface. */
  onChartResize?: (width: number, height: number) => void;
};

/**
 * Set around charts drawn under a CSS scale. Recharts first measures what is
 * on screen, which a scale has shrunk, and only later the size it lays out in;
 * the chart would draw itself twice. Here it is given the layout size at once.
 */
const ScaledChartContext = React.createContext(false);

function ScaledCharts({ children }: { children: React.ReactNode }) {
  return <ScaledChartContext value={true}>{children}</ScaledChartContext>;
}

/** The size an element lays out in, known before it is painted. */
function useLayoutSize(
  ref: React.RefObject<HTMLDivElement | null>,
  enabled: boolean,
) {
  const [size, setSize] = React.useState<{ width: number; height: number }>();
  React.useLayoutEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element;
      setSize((current) =>
        current?.width === width && current.height === height
          ? current
          : { width, height },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [enabled, ref]);
  return size;
}

function ChartContainer({
  id,
  className,
  children,
  config = EMPTY_CHART_CONFIG,
  onChartResize,
  ...props
}: ChartContainerProps) {
  const uniqueId = React.useId();
  const chartId = `chart-${id || uniqueId.replace(/:/g, "")}`;
  const chartRef = React.useRef<HTMLDivElement>(null);
  const contextValue = React.useMemo(() => ({ config }), [config]);
  const layered = React.useContext(LayerManagerContext) !== null;
  const scaled = React.useContext(ScaledChartContext);
  const layoutSize = useLayoutSize(chartRef, scaled);

  React.useEffect(() => {
    if (!onChartResize) return;
    const bounds = chartRef.current?.getBoundingClientRect();
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      onChartResize(bounds.width, bounds.height);
    }
  }, [onChartResize]);

  return (
    <ChartContext.Provider value={contextValue}>
      <div
        ref={chartRef}
        data-slot="chart"
        data-chart={chartId}
        className={cn(
          "relative flex aspect-video justify-center text-xs [&_.recharts-cartesian-axis-tick_text]:fill-muted-foreground [&_.recharts-cartesian-grid_line[stroke='#ccc']]:stroke-border/50 [&_.recharts-curve.recharts-tooltip-cursor]:stroke-border [&_.recharts-dot[stroke='#fff']]:stroke-transparent [&_.recharts-layer]:outline-hidden [&_.recharts-polar-grid_[stroke='#ccc']]:stroke-border [&_.recharts-radial-bar-background-sector]:fill-muted [&_.recharts-rectangle.recharts-tooltip-cursor]:fill-muted [&_.recharts-reference-line_[stroke='#ccc']]:stroke-border [&_.recharts-sector]:outline-hidden [&_.recharts-sector[stroke='#fff']]:stroke-transparent [&_.recharts-surface]:outline-hidden [&_.recharts-tooltip-wrapper]:z-[100]",
          className,
        )}
        {...props}
      >
        <ChartStyle id={chartId} config={config} />
        {scaled && !layoutSize ? null : (
          <ResponsiveContainer
            {...layoutSize}
            debounce={CHART_RESIZE_DEBOUNCE_MS}
            onResize={onChartResize}
          >
            {layered && React.isValidElement(children)
              ? floatTooltips(children, chartId, chartRef)
              : children}
          </ResponsiveContainer>
        )}
      </div>
    </ChartContext.Provider>
  );
}

const ChartStyle = React.memo(function ChartStyle({
  id,
  config = EMPTY_CHART_CONFIG,
}: {
  id: string;
  config?: ChartConfig;
}) {
  const colorConfig = Object.entries(config).filter(
    ([, config]) => config.theme || config.color,
  );

  if (!colorConfig.length) {
    return null;
  }

  return (
    <style
      dangerouslySetInnerHTML={{
        __html: Object.entries(THEMES)
          .map(
            ([theme, prefix]) => `
${prefix} [data-chart=${id}] {
${colorConfig
  .map(([key, itemConfig]) => {
    const color =
      itemConfig.theme?.[theme as keyof typeof itemConfig.theme] ||
      itemConfig.color;
    return color ? `  --color-${key}: ${color};` : null;
  })
  .join("\n")}
}
`,
          )
          .join("\n"),
      }}
    />
  );
});

// Keep the original Recharts component identity. Recharts uses it to detect
// the tooltip child and wire mouse interaction handlers onto the chart.
const ChartTooltip = Tooltip;

const CHART_AXIS_TICK_FONT_SIZE = 12;
const CHART_AXIS_CHARACTER_WIDTH_EM = 0.6;
const RECHARTS_AXIS_TICK_SIZE = 6;
const MIN_CHART_Y_AXIS_WIDTH = 24;

export function calculateChartYAxisWidth(
  labels: readonly string[],
  tickMargin: number,
) {
  if (labels.length === 0) return MIN_CHART_Y_AXIS_WIDTH;

  const widestLabelLength = labels.reduce(
    (longest, label) => Math.max(longest, label.length),
    0,
  );

  // ChartContainer standardizes ticks to a 12px monospace font. Recharts
  // positions tick text after its 6px tick offset and the supplied margin.
  return Math.max(
    MIN_CHART_Y_AXIS_WIDTH,
    Math.ceil(
      widestLabelLength *
        CHART_AXIS_TICK_FONT_SIZE *
        CHART_AXIS_CHARACTER_WIDTH_EM +
        RECHARTS_AXIS_TICK_SIZE +
        tickMargin,
    ) + 1,
  );
}

export function createChartNumberFormatter(locale?: string): Intl.NumberFormat {
  return new Intl.NumberFormat(locale);
}

function ChartTooltipIndicator({
  color,
  className,
}: {
  color: string;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-[0.833em] shrink-0 rounded-none",
        className,
      )}
      style={{ backgroundColor: color }}
    />
  );
}

function ChartTooltipContent({
  active,
  payload,
  className,
  indicator = "dot",
  hideLabel = false,
  hideIndicator = false,
  label,
  labelFormatter,
  labelClassName,
  formatter,
  color,
  nameKey,
  labelKey,
  locale,
}: React.ComponentProps<typeof Tooltip> &
  React.ComponentProps<"div"> & {
    hideLabel?: boolean;
    hideIndicator?: boolean;
    indicator?: "line" | "dot" | "dashed";
    nameKey?: string;
    labelKey?: string;
    locale?: string;
  }) {
  const config = useChartConfig();

  const tooltipLabel = React.useMemo(() => {
    if (hideLabel || !payload?.length) {
      return null;
    }

    const [item] = payload;
    const key = `${labelKey || item?.dataKey || item?.name || "value"}`;
    const itemConfig = getPayloadConfigFromPayload(config, item, key);
    const value =
      !labelKey && typeof label === "string"
        ? config[label as keyof typeof config]?.label || label
        : itemConfig?.label;

    if (labelFormatter) {
      return (
        <div className={cn("font-medium", labelClassName)}>
          {labelFormatter(value, payload)}
        </div>
      );
    }

    if (!value) {
      return null;
    }

    return <div className={cn("font-medium", labelClassName)}>{value}</div>;
  }, [
    label,
    labelFormatter,
    payload,
    hideLabel,
    labelClassName,
    config,
    labelKey,
  ]);

  if (!active || !payload?.length) {
    return null;
  }

  const nestLabel = payload.length === 1 && indicator !== "dot";

  return (
    <div
      className={cn(
        "grid min-w-32 items-start gap-1.5 rounded-none border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl",
        className,
      )}
    >
      {!nestLabel ? tooltipLabel : null}
      <div className="grid gap-1.5">
        {payload
          .filter((item) => item.type !== "none")
          .map((item, index) => {
            const key = `${nameKey || item.name || item.dataKey || "value"}`;
            const itemConfig = getPayloadConfigFromPayload(config, item, key);
            const indicatorColor = color || item.payload.fill || item.color;

            return (
              <div
                key={item.dataKey}
                className={cn(
                  "flex w-full flex-wrap items-stretch gap-2 [&>svg]:h-2.5 [&>svg]:w-2.5 [&>svg]:text-muted-foreground",
                  indicator === "dot" && "items-center",
                )}
              >
                {formatter && item?.value !== undefined && item.name ? (
                  formatter(item.value, item.name, item, index, item.payload)
                ) : (
                  <>
                    {itemConfig?.icon ? (
                      <itemConfig.icon className="size-2.5 text-muted-foreground" />
                    ) : (
                      !hideIndicator &&
                      (indicator === "dot" ? (
                        <ChartTooltipIndicator color={indicatorColor} />
                      ) : (
                        <div
                          className={cn(
                            "shrink-0 rounded-[2px] border-(--color-border) bg-(--color-bg)",
                            {
                              "w-1": indicator === "line",
                              "w-0 border-[1.5px] border-dashed bg-transparent":
                                indicator === "dashed",
                              "my-0.5": nestLabel && indicator === "dashed",
                            },
                          )}
                          style={
                            {
                              "--color-bg": indicatorColor,
                              "--color-border": indicatorColor,
                            } as React.CSSProperties
                          }
                        />
                      ))
                    )}
                    <div
                      className={cn(
                        "flex flex-1 justify-between leading-none",
                        nestLabel ? "items-end" : "items-center",
                      )}
                    >
                      <div className="grid gap-1.5">
                        {nestLabel ? tooltipLabel : null}
                        <span className="text-muted-foreground">
                          {itemConfig?.label || item.name}
                        </span>
                      </div>
                      {item.value !== undefined && item.value !== null && (
                        <span className="font-mono font-medium text-foreground tabular-nums">
                          {typeof item.value === "number"
                            ? createChartNumberFormatter(locale).format(
                                item.value,
                              )
                            : Array.isArray(item.value)
                              ? item.value
                                  .map((entry) =>
                                    typeof entry === "number"
                                      ? createChartNumberFormatter(
                                          locale,
                                        ).format(entry)
                                      : String(entry),
                                  )
                                  .join(", ")
                              : String(item.value)}
                        </span>
                      )}
                    </div>
                  </>
                )}
              </div>
            );
          })}
      </div>
    </div>
  );
}

const ChartLegend = Legend;

function ChartLegendContent({
  className,
  hideIcon = false,
  payload,
  verticalAlign = "bottom",
  nameKey,
}: React.ComponentProps<"div"> &
  Pick<LegendProps, "payload" | "verticalAlign"> & {
    hideIcon?: boolean;
    nameKey?: string;
  }) {
  const config = useChartConfig();

  if (!payload?.length) {
    return null;
  }

  return (
    <div
      className={cn(
        "flex items-center justify-center gap-4",
        verticalAlign === "top" ? "pb-3" : "pt-3",
        className,
      )}
    >
      {payload
        .filter((item) => item.type !== "none")
        .map((item) => {
          const key = `${nameKey || item.dataKey || "value"}`;
          const itemConfig = getPayloadConfigFromPayload(config, item, key);

          return (
            <div
              key={item.value}
              className={cn(
                "flex items-center gap-2 text-xs font-medium [&>svg]:h-3 [&>svg]:w-3 [&>svg]:text-muted-foreground",
              )}
            >
              {itemConfig?.icon && !hideIcon ? (
                <itemConfig.icon className="size-3 text-muted-foreground" />
              ) : (
                <div
                  className="size-2.5 shrink-0 rounded-none"
                  style={{
                    backgroundColor: item.color,
                  }}
                />
              )}
              {itemConfig?.label}
            </div>
          );
        })}
    </div>
  );
}

function getPayloadConfigFromPayload(
  config: ChartConfig,
  payload: unknown,
  key: string,
) {
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }

  const payloadPayload =
    "payload" in payload &&
    typeof payload.payload === "object" &&
    payload.payload !== null
      ? payload.payload
      : undefined;

  let configLabelKey: string = key;

  if (
    key in payload &&
    typeof payload[key as keyof typeof payload] === "string"
  ) {
    configLabelKey = payload[key as keyof typeof payload] as string;
  } else if (
    payloadPayload &&
    key in payloadPayload &&
    typeof payloadPayload[key as keyof typeof payloadPayload] === "string"
  ) {
    configLabelKey = payloadPayload[
      key as keyof typeof payloadPayload
    ] as string;
  }

  return configLabelKey in config
    ? config[configLabelKey]
    : config[key as keyof typeof config];
}

export {
  ChartContainer,
  ChartFloatingTooltip,
  ChartLegend,
  ChartLegendContent,
  ChartStyle,
  ChartTooltip,
  ChartTooltipContent,
  ChartTooltipIndicator,
  ScaledCharts,
  useChartConfig,
};

export type ChartLegendProps = React.ComponentPropsWithRef<typeof ChartLegend>;
export type ChartLegendContentProps = React.ComponentPropsWithRef<
  typeof ChartLegendContent
>;
export type ChartStyleProps = React.ComponentPropsWithRef<typeof ChartStyle>;
export type ChartTooltipProps = React.ComponentPropsWithRef<
  typeof ChartTooltip
>;
export type ChartTooltipContentProps = React.ComponentPropsWithRef<
  typeof ChartTooltipContent
>;
export type ChartTooltipIndicatorProps = React.ComponentPropsWithRef<
  typeof ChartTooltipIndicator
>;

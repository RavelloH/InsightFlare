import {
  type KeyboardEvent,
  memo,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useMemo,
  useState,
} from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { OverlayScrollbar } from "@insightflare/ui/overlay-scrollbar";
import { Spinner } from "@insightflare/ui/spinner";

import { cn } from "../utils/cn";
import {
  SVG_AXIS_FILL,
  SVG_AXIS_FONT,
  SVG_MARK_GAP,
  svgFit,
  svgTextWidth,
  type SvgTip,
  SvgTooltipLayer,
  useSvgBox,
} from "./chart-svg-kit";
import {
  layoutSankey,
  type SankeyLayoutLink,
  type SankeyLayoutNode,
} from "./sankey-layout";

export interface SankeyChartNode extends SankeyLayoutNode {
  readonly label: string;
  readonly color: string;
  /** Whether `onNodeSelect` takes this node. */
  readonly selectable?: boolean;
}

export interface SankeyChartLink extends SankeyLayoutLink {
  /** More lines for the tooltip. */
  readonly details?: SvgTip["rows"];
}

export interface SankeyChartProps {
  /** Keep the same order in every column. */
  readonly nodes: readonly SankeyChartNode[];
  /** Each one goes to a later column. */
  readonly links: readonly SankeyChartLink[];
  /** Names above the columns, from left to right. */
  readonly columnLabels: readonly string[];
  /** A second line below each of the names. */
  readonly columnDetails?: readonly string[];
  readonly ariaLabel: string;
  /** What the width of a band stands for. */
  readonly valueLabel: string;
  readonly formatValue: (value: number) => string;
  readonly emptyLabel?: string;
  readonly loading?: boolean;
  readonly loadingLabel?: string;
  readonly className?: string;
  /** Gets the drawn node as well, for a menu next to it. */
  readonly onNodeSelect?: (id: string, element: SVGElement) => void;
}

const NODE_WIDTH = 10;
const HEADER = 26;
const DETAIL_HEIGHT = 14;
/** Room for a short label in every column, in rem. */
const COLUMN_WIDTH = 7.5;
const MIN_WIDTH = 40;
const LABEL_GAP = 6;
const LABEL_HEIGHT = 14;
const MAX_LAST_LABEL = 160;

/** What the pointer is on; everything connected to it stays visible. */
type Focus =
  | { readonly kind: "node"; readonly id: string }
  | { readonly kind: "link"; readonly index: number };

/**
 * How values flow from column to column. The width of a band and the height of
 * a node are to scale, across all columns.
 */
export const SankeyChart = memo(function SankeyChart({
  nodes,
  links,
  columnLabels,
  columnDetails,
  ariaLabel,
  valueLabel,
  formatValue,
  emptyLabel,
  loading = false,
  loadingLabel,
  className,
  onNodeSelect,
}: SankeyChartProps) {
  const { ref, box } = useSvgBox({ width: 880, height: 320 });
  const [focus, setFocus] = useState<Focus | null>(null);
  const header = HEADER + (columnDetails ? DETAIL_HEIGHT : 0);
  const byId = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );
  const layout = useMemo(() => {
    const last = Math.max(0, ...nodes.map(({ column }) => column));
    const reached = (id: string) =>
      links.reduce(
        (sum, link) => sum + (link.target === id ? link.value : 0),
        0,
      );
    // The labels of the last column stand to the right of it, with values.
    const margin =
      LABEL_GAP +
      Math.min(
        MAX_LAST_LABEL,
        Math.max(
          0,
          svgTextWidth(columnLabels[last] ?? "") - NODE_WIDTH,
          svgTextWidth(columnDetails?.[last] ?? "") - NODE_WIDTH,
          ...nodes.flatMap(({ id, column, label }) =>
            column === last
              ? [svgTextWidth(`${label} ${formatValue(reached(id))}`)]
              : [],
          ),
        ),
      );
    const width = Math.max(NODE_WIDTH, box.width - margin);
    return {
      ...layoutSankey(nodes, links, {
        width,
        height: Math.max(0, box.height - header),
        nodeWidth: NODE_WIDTH,
        gap: 8,
        labelHeight: LABEL_HEIGHT,
      }),
      last,
      margin,
      step: last ? (width - NODE_WIDTH) / last : width,
    };
  }, [box, columnDetails, columnLabels, formatValue, header, links, nodes]);

  const tips = useMemo((): SvgTip[] => {
    const total = (value: number) => ({
      label: valueLabel,
      value: formatValue(value),
    });
    return [
      ...layout.nodes.map(({ id, value }) => {
        const node = byId.get(id)!;
        return {
          title: node.label,
          rows: [{ ...total(value), color: node.color }],
        };
      }),
      ...layout.links.map(({ index, source, target }) => {
        const link = links[index]!;
        const from = byId.get(source)!;
        return {
          title: `${from.label} → ${byId.get(target)!.label}`,
          rows: [
            { ...total(link.value), color: from.color },
            ...(link.details ?? []),
          ],
        };
      }),
    ];
  }, [byId, formatValue, layout, links, valueLabel]);

  const track = useCallback(
    (event: ReactPointerEvent) => {
      const mark =
        event.target instanceof Element
          ? event.target.closest("[data-canvas-tip]")
          : null;
      const tip = mark ? Number(mark.getAttribute("data-canvas-tip")) : -1;
      const node = layout.nodes[tip];
      const link = layout.links[tip - layout.nodes.length];
      // Keeps the last value if nothing changed, so moves cost no rendering.
      setFocus((current) => {
        if (node)
          return current?.kind === "node" && current.id === node.id
            ? current
            : { kind: "node", id: node.id };
        if (link)
          return current?.kind === "link" && current.index === link.index
            ? current
            : { kind: "link", index: link.index };
        return null;
      });
    },
    [layout],
  );

  const activeLink = (link: (typeof layout.links)[number]) =>
    focus?.kind === "link"
      ? link.index === focus.index
      : link.source === focus?.id || link.target === focus?.id;
  const linked = new Set(
    focus
      ? layout.links
          .filter(activeLink)
          .flatMap(({ source, target }) => [source, target])
      : [],
  );
  const empty = !layout.nodes.length;
  return (
    <div className={cn("relative h-80 w-full", className)}>
      <OverlayScrollbar
        axis="horizontal"
        className="h-full"
        contentClassName="h-full"
      >
        <div
          ref={ref}
          className="h-full"
          style={{
            minWidth: `${Math.max(MIN_WIDTH, columnLabels.length * COLUMN_WIDTH)}rem`,
          }}
        >
          <SvgTooltipLayer tips={tips} className="h-full">
            <svg
              // An image has no parts that can be chosen.
              role={onNodeSelect ? "group" : "img"}
              aria-label={ariaLabel}
              width={box.width}
              height={box.height}
              viewBox={`0 0 ${box.width} ${box.height}`}
              className={cn(
                "block transition-opacity duration-200",
                (empty || loading) && "opacity-40",
              )}
              onPointerMove={track}
              onPointerLeave={() => setFocus(null)}
            >
              {empty
                ? null
                : columnLabels
                    .slice(0, layout.last + 1)
                    .map((label, column) => {
                      const x = column * layout.step;
                      const room =
                        column === layout.last
                          ? layout.margin + NODE_WIDTH
                          : layout.step - LABEL_GAP;
                      const detail = columnDetails?.[column];
                      return (
                        <text
                          key={column}
                          x={x}
                          y={SVG_AXIS_FONT}
                          fontSize={SVG_AXIS_FONT}
                          fill={SVG_AXIS_FILL}
                        >
                          {svgFit(label, room)}
                          {detail ? (
                            <tspan
                              x={x}
                              dy={DETAIL_HEIGHT}
                              fill="var(--color-foreground)"
                            >
                              {svgFit(detail, room)}
                            </tspan>
                          ) : null}
                        </text>
                      );
                    })}
              <g transform={`translate(0 ${header})`}>
                <g fill="none">
                  {layout.links.map((link, index) => (
                    <path
                      key={link.index}
                      data-canvas-tip={layout.nodes.length + index}
                      d={link.path}
                      stroke={byId.get(link.source)!.color}
                      strokeWidth={Math.max(1, link.width)}
                      className="transition-[stroke-opacity] duration-150"
                      strokeOpacity={
                        focus ? (activeLink(link) ? 0.6 : 0.1) : 0.32
                      }
                    />
                  ))}
                </g>
                {layout.nodes.map(
                  ({ id, column, x, y, height, value }, index) => {
                    const node = byId.get(id)!;
                    const room =
                      (column === layout.last
                        ? layout.margin
                        : layout.step - NODE_WIDTH) - LABEL_GAP;
                    const label = svgFit(node.label, room);
                    const amount = formatValue(value);
                    const select = node.selectable ? onNodeSelect : undefined;
                    return (
                      <g
                        key={id}
                        data-canvas-tip={index}
                        className={cn(
                          "transition-opacity duration-150",
                          select &&
                            "cursor-pointer outline-none focus-visible:[&>rect:first-child]:stroke-ring focus-visible:[&>rect:first-child]:stroke-2",
                        )}
                        {...(select && {
                          role: "button",
                          tabIndex: 0,
                          "aria-haspopup": "menu" as const,
                          "aria-label": `${node.label}, ${amount} ${valueLabel}`,
                          onClick: (event: MouseEvent<SVGGElement>) =>
                            select(id, event.currentTarget),
                          onKeyDown: (event: KeyboardEvent<SVGGElement>) => {
                            if (event.key !== "Enter" && event.key !== " ")
                              return;
                            event.preventDefault();
                            select(id, event.currentTarget);
                          },
                        })}
                        opacity={
                          !focus ||
                          linked.has(id) ||
                          (focus.kind === "node" && focus.id === id)
                            ? 1
                            : 0.35
                        }
                      >
                        <rect
                          x={x}
                          y={y}
                          width={NODE_WIDTH}
                          height={Math.max(1, height)}
                          fill={node.color}
                        />
                        {/* Easier to hit than a low node. */}
                        <rect
                          x={x - 4}
                          y={
                            y + height / 2 - Math.max(height, LABEL_HEIGHT) / 2
                          }
                          width={
                            NODE_WIDTH +
                            8 +
                            (select ? LABEL_GAP + svgTextWidth(label) : 0)
                          }
                          height={Math.max(height, LABEL_HEIGHT)}
                          fill="transparent"
                        />
                        <text
                          x={x + NODE_WIDTH + LABEL_GAP}
                          y={y + height / 2}
                          dominantBaseline="central"
                          fontSize={SVG_AXIS_FONT}
                          fill="var(--color-foreground)"
                          stroke={SVG_MARK_GAP}
                          strokeWidth={3}
                          strokeLinejoin="round"
                          paintOrder="stroke"
                          pointerEvents="none"
                        >
                          {label}
                          {svgTextWidth(`${label} ${amount}`) <= room ? (
                            <tspan fill={SVG_AXIS_FILL}>{` ${amount}`}</tspan>
                          ) : null}
                        </text>
                      </g>
                    );
                  },
                )}
              </g>
            </svg>
          </SvgTooltipLayer>
        </div>
      </OverlayScrollbar>
      <AutoTransition
        initial={false}
        duration={0.2}
        transitionKey={loading ? "loading" : empty ? "empty" : "ready"}
        className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-muted-foreground"
      >
        {loading ? (
          <Spinner className="size-5" aria-label={loadingLabel} />
        ) : empty ? (
          emptyLabel
        ) : null}
      </AutoTransition>
    </div>
  );
});

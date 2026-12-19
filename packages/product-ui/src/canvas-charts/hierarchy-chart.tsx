import { type ReactNode, useId, useMemo, useState } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import { Cell, Pie, PieChart, Treemap } from "recharts";

import { useChartAnimation } from "../charts/chart-chrome";
import { SVG_AXIS_FONT, SVG_MARK_GAP, svgFit } from "../charts/chart-svg-kit";
import {
  CanvasChartFrame,
  type CanvasChartTip,
  CanvasChartTipBox,
} from "./plot-kit";

/**
 * Treemaps and sunbursts drawn with Recharts. The app builds the tree
 * (weights, colours, tooltips); this file only lays it out, so both presets
 * hover and read like the other migrated charts.
 *
 * Unstable: the canvas-charts entry point is not covered by semver yet.
 */

export interface CanvasHierarchyNode {
  readonly key: string;
  readonly name: string;
  /** Total weight below this node, for the layout. */
  readonly size: number;
  /** The exact value as the dataset formats it. */
  readonly shown: string;
  readonly color: string;
  readonly opacity: number;
  readonly hatch: boolean;
  readonly dash?: string;
  readonly tip: CanvasChartTip;
  /** The signed change against the header's previous period, if compared. */
  readonly change?: string;
  readonly children: readonly CanvasHierarchyNode[];
}

export interface CanvasHierarchyScene {
  readonly kind: "treemap" | "sunburst";
  readonly nodes: readonly CanvasHierarchyNode[];
  /** Deepest level, counted from one. */
  readonly depth: number;
  /** The whole's change badge against the previous period (sunburst). */
  readonly center?: ReactNode;
  readonly legend: readonly {
    readonly key: string;
    readonly label: string;
    readonly color: string;
  }[];
}

const TEXT_ON_MARK = "white";
/** Opacity of the blocks around the hovered one. */
const DIMMED = 0.6;

interface TreemapCellProps {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  readonly depth?: number;
  readonly children?: unknown;
  readonly node?: CanvasHierarchyNode;
  readonly hovered: string | null;
}

/** One treemap leaf: inset by the card-coloured gap, with its name inside. */
function TreemapCell({
  x = 0,
  y = 0,
  width = 0,
  height = 0,
  depth = 0,
  children,
  node,
  hovered,
}: TreemapCellProps) {
  const hatchId = useId().replace(/:/g, "");
  // Recharts calls this for the root and every group too; only leaves draw.
  if (!node || depth === 0 || (Array.isArray(children) && children.length))
    return null;
  if (!(width > 0 && height > 0)) return null;
  const inset = Math.min(1, width / 4, height / 4);
  const budget = width - 10;
  const dim = hovered != null && hovered !== node.key;
  return (
    <g>
      {node.hatch ? (
        <defs>
          <pattern
            id={hatchId}
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
          >
            <path d="M0 5L5 0" stroke="var(--color-border)" />
          </pattern>
        </defs>
      ) : null}
      <rect
        role="img"
        aria-label={`${node.name}: ${node.shown}`}
        x={x + inset}
        y={y + inset}
        width={Math.max(0.5, width - inset * 2)}
        height={Math.max(0.5, height - inset * 2)}
        fill={node.hatch ? `url(#${hatchId})` : node.color}
        fillOpacity={node.opacity * (dim ? DIMMED : 1)}
        stroke={node.dash || node.hatch ? "var(--color-border)" : SVG_MARK_GAP}
        strokeDasharray={node.dash}
        strokeWidth={1}
        className="transition-[fill-opacity]"
      />
      {width >= 36 && height >= 18 && !node.hatch ? (
        <text
          aria-hidden="true"
          x={x + 5}
          y={y + 14}
          fill={TEXT_ON_MARK}
          // Recharts sets a stroke on the chart; text must not inherit it.
          stroke="none"
          fontSize={SVG_AXIS_FONT}
          pointerEvents="none"
        >
          <tspan fontWeight={500}>{svgFit(node.name, budget)}</tspan>
          {height >= 34 ? (
            <tspan x={x + 5} dy={14} fillOpacity={0.85} className="font-mono">
              {svgFit(node.shown, budget)}
            </tspan>
          ) : null}
          {node.change && height >= 50 ? (
            <tspan
              data-canvas-reference
              x={x + 5}
              dy={14}
              fillOpacity={0.85}
              className="font-mono"
            >
              {svgFit(node.change, budget)}
            </tspan>
          ) : null}
        </text>
      ) : null}
    </g>
  );
}

interface TreemapDatum {
  readonly name: string;
  readonly size?: number;
  readonly node: CanvasHierarchyNode;
  readonly children?: readonly TreemapDatum[];
}

function treemapData(nodes: readonly CanvasHierarchyNode[]): TreemapDatum[] {
  return nodes
    .filter((node) => node.size > 0)
    .map((node) =>
      node.children.length
        ? { name: node.key, node, children: treemapData(node.children) }
        : { name: node.key, size: node.size, node },
    );
}

function nodeOf(payload: unknown): CanvasHierarchyNode | undefined {
  return (payload as { node?: CanvasHierarchyNode } | undefined)?.node;
}

function TreemapChart({ scene }: { readonly scene: CanvasHierarchyScene }) {
  const [hovered, setHovered] = useState<string | null>(null);
  const data = useMemo(() => treemapData(scene.nodes), [scene]);
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <Treemap
        data={data}
        dataKey="size"
        nameKey="name"
        aspectRatio={4 / 3}
        // Recharts flies every block in from a random spot; keep it still.
        isAnimationActive={false}
        onMouseEnter={(item) => setHovered(nodeOf(item)?.key ?? null)}
        onMouseLeave={() => setHovered(null)}
        content={<TreemapCell hovered={hovered} />}
      >
        <ChartTooltip
          cursor={false}
          isAnimationActive={false}
          content={({ active, payload }) =>
            active ? (
              <CanvasChartTipBox tip={nodeOf(payload?.[0]?.payload)?.tip} />
            ) : null
          }
        />
      </Treemap>
    </ChartContainer>
  );
}

interface RingSegment {
  readonly key: string;
  readonly size: number;
  /** Empty where a shorter branch ends before this ring. */
  readonly node?: CanvasHierarchyNode;
}

/**
 * One ring per level, in the same order as the level above it, so every
 * segment sits right outside its parent. A branch that ends early leaves an
 * empty segment in the rings beyond it.
 */
function sunburstRings(
  nodes: readonly CanvasHierarchyNode[],
  depth: number,
): RingSegment[][] {
  const rings: RingSegment[][] = Array.from({ length: depth }, () => []);
  const walk = (node: CanvasHierarchyNode, level: number) => {
    if (!(node.size > 0)) return;
    rings[level]?.push({ key: node.key, size: node.size, node });
    if (node.children.length)
      for (const child of node.children) walk(child, level + 1);
    else
      for (let rest = level + 1; rest < depth; rest++)
        rings[rest]?.push({ key: `${node.key}:gap`, size: node.size });
  };
  for (const node of nodes) walk(node, 0);
  return rings;
}

function SunburstChart({ scene }: { readonly scene: CanvasHierarchyScene }) {
  const animation = useChartAnimation();
  const [hovered, setHovered] = useState<string | null>(null);
  const rings = useMemo(() => sunburstRings(scene.nodes, scene.depth), [scene]);
  // A hole of about a quarter, then equal rings out to the edge.
  const hole = 28;
  const outer = 98;
  const ring = (outer - hole) / Math.max(1, rings.length);
  const chart = (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <PieChart margin={{ top: 0, right: 0, bottom: 0, left: 0 }}>
        <ChartTooltip
          cursor={false}
          isAnimationActive={false}
          content={({ active, payload }) =>
            active ? (
              <CanvasChartTipBox tip={nodeOf(payload?.[0]?.payload)?.tip} />
            ) : null
          }
        />
        {rings.map((segments, level) => (
          <Pie
            key={level}
            data={segments}
            dataKey="size"
            nameKey="key"
            startAngle={90}
            endAngle={-270}
            innerRadius={`${hole + ring * level}%`}
            outerRadius={`${hole + ring * (level + 1)}%`}
            stroke={SVG_MARK_GAP}
            strokeWidth={1.5}
            onMouseEnter={(entry: unknown) =>
              setHovered(
                nodeOf((entry as { payload?: unknown })?.payload)?.key ?? null,
              )
            }
            onMouseLeave={() => setHovered(null)}
            {...animation}
          >
            {segments.map((segment) => (
              <Cell
                key={segment.key}
                fill={segment.node ? segment.node.color : "transparent"}
                stroke={segment.node ? SVG_MARK_GAP : "none"}
                fillOpacity={
                  segment.node
                    ? segment.node.opacity *
                      (hovered != null && hovered !== segment.key ? DIMMED : 1)
                    : 0
                }
                aria-label={
                  segment.node
                    ? `${segment.node.name}: ${segment.node.shown}`
                    : undefined
                }
                className="outline-none transition-[fill-opacity]"
              />
            ))}
          </Pie>
        ))}
      </PieChart>
    </ChartContainer>
  );
  if (!scene.center) return chart;
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {chart}
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
        <span className="pointer-events-auto" data-canvas-reference>
          {scene.center}
        </span>
      </div>
    </div>
  );
}

/** Treemap or sunburst inside the shared plot frame and legend. */
export function CanvasHierarchyChart({
  scene,
}: {
  readonly scene: CanvasHierarchyScene;
}) {
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-canvas-hierarchy-legend={
        scene.legend.length ? scene.kind : undefined
      }
    >
      <CanvasChartFrame legend={scene.legend}>
        {scene.kind === "sunburst" ? (
          <SunburstChart scene={scene} />
        ) : (
          <TreemapChart scene={scene} />
        )}
      </CanvasChartFrame>
    </div>
  );
}

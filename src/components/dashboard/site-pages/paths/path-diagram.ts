import type {
  SankeyChartLink,
  SankeyChartNode,
} from "@insightflare/product-ui/charts";

import { compositionColors } from "@/components/dashboard/site-pages/revenue/revenue-trend";
import {
  OTHER_NODE,
  type SessionPathDirection,
  type SessionPathFlow,
} from "@/lib/session-paths/report";

export interface PathDiagramLabels {
  readonly node: (node: string) => string;
  /** Pages and events that a step does not name. */
  readonly other: string;
  /** Nothing comes further from the anchor. */
  readonly end: string;
  /** The heading of a step, counted from the anchor. */
  readonly step: (step: number) => string;
}

const muted = (percent: number) =>
  `color-mix(in oklab, var(--muted-foreground) ${percent}%, transparent)`;

/**
 * One column for each step. Paths that lead to an end have it on the right.
 * The most common pages and events have the same colour in every column.
 */
export function createPathDiagram(
  flows: readonly SessionPathFlow[],
  direction: SessionPathDirection,
  labels: PathDiagramLabels,
  describe: (sessions: number) => SankeyChartLink["details"],
): {
  readonly nodes: readonly SankeyChartNode[];
  readonly links: readonly SankeyChartLink[];
  readonly columnLabels: readonly string[];
} {
  const last = Math.max(0, ...flows.map(({ step }) => step + 1));
  const columnOf = (step: number) =>
    direction === "forward" ? step - 1 : last - step;
  const id = (step: number, node: string | null) =>
    node === null ? `${step}:end` : `${step}:node:${node}`;

  const nodes = new Map<
    string,
    { step: number; node: string | null; sessions: number }
  >();
  const add = (step: number, node: string | null, sessions: number) => {
    const key = id(step, node);
    const known = nodes.get(key);
    if (known) known.sessions += sessions;
    else nodes.set(key, { step, node, sessions });
  };
  for (const { step, source, target, sessions } of flows) {
    // Later sources are the targets of the step before them.
    if (step === 1) add(step, source, sessions);
    add(step + 1, target, sessions);
  }
  const sums = new Map<string, number>();
  for (const { node, sessions } of nodes.values())
    if (node) sums.set(node, (sums.get(node) ?? 0) + sessions);
  const colors = compositionColors(
    [...sums].sort((a, b) => b[1] - a[1]).map(([value]) => ({ value })),
  );

  const rank = (node: string | null) =>
    node === null ? 2 : node === OTHER_NODE ? 1 : 0;
  return {
    nodes: [...nodes]
      .sort(
        ([, a], [, b]) =>
          a.step - b.step ||
          rank(a.node) - rank(b.node) ||
          b.sessions - a.sessions,
      )
      .map(([key, { step, node }]) => ({
        id: key,
        column: columnOf(step),
        label:
          node === null
            ? labels.end
            : node === OTHER_NODE
              ? labels.other
              : labels.node(node),
        color:
          node === null
            ? muted(30)
            : (colors.get(node) ?? muted(node === OTHER_NODE ? 55 : 85)),
      })),
    links: flows.map(({ step, source, target, sessions }) => {
      const near = id(step, source);
      const far = id(step + 1, target);
      return {
        ...(direction === "forward"
          ? { source: near, target: far }
          : { source: far, target: near }),
        value: sessions,
        details: describe(sessions),
      };
    }),
    columnLabels: Array.from({ length: last }, (_, column) =>
      labels.step(direction === "forward" ? column + 1 : last - column),
    ),
  };
}

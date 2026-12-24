import type {
  SankeyChartLink,
  SankeyChartNode,
} from "@insightflare/product-ui/charts";

import { compositionColors } from "@/components/dashboard/site-pages/revenue/revenue-trend";
import {
  MORE_STEPS,
  OTHER_NODE,
  type SessionPathDirection,
  type SessionPathFlow,
  type SessionPathPosition,
} from "@/lib/session-paths/report";

/** What can be chosen in the diagram. */
export interface PathDiagramNode {
  /** The page or event; null if there is none, so the path is over. */
  readonly node: string | null;
  /** Its sessions; null for all that have a path. */
  readonly position: SessionPathPosition | null;
  readonly column: number;
  readonly label: string;
}

export interface PathDiagramLabels {
  readonly node: (node: string) => string;
  /** Pages and events that a step does not name. */
  readonly other: string;
  /** There is no other step. */
  readonly end: string;
  /** Steps that do not fit before the target. */
  readonly more: string;
  /** Paths that only consist of the target. */
  readonly single: string;
  /** The heading of a step, counted in the direction. */
  readonly step: (step: number) => string;
  readonly target: string;
}

const muted = (percent: number) =>
  `color-mix(in oklab, var(--muted-foreground) ${percent}%, transparent)`;

/**
 * One column for each step, and a last one for the target if there is one:
 * all paths reach it, after however many steps.
 * The most common pages and events have the same colour in every column.
 */
export function createPathDiagram(
  flows: readonly SessionPathFlow[],
  direction: SessionPathDirection,
  labels: PathDiagramLabels,
  /** `of` are the sessions at the step where a link comes from, counted in the
   * direction. */
  describe: (sessions: number, of: number) => SankeyChartLink["details"],
  target: {
    readonly node: string;
    /** Sessions with no other step. */
    readonly single: number;
  } | null = null,
): {
  readonly nodes: readonly SankeyChartNode[];
  readonly links: readonly SankeyChartLink[];
  readonly columnLabels: readonly string[];
  /** Sessions with a page or event in each column, in the same order. Null for
   * the steps that are left out. */
  readonly columnSessions: readonly (number | null)[];
  /** By the ID of their node. The other nodes add up several things. */
  readonly choices: ReadonlyMap<string, PathDiagramNode>;
} {
  const inner = Math.max(
    target?.single ? 1 : 0,
    ...flows.map(({ step }) => (target ? step : step + 1)),
  );
  const hidden = flows
    .filter((flow) => target && flow.target === MORE_STEPS)
    .reduce((sum, { sessions }) => sum + sessions, 0);
  const moreStep = inner + 1;
  const targetStep = inner + (hidden ? 2 : 1);
  const last = target && inner ? targetStep : inner;
  const columnOf = (step: number) =>
    direction === "forward" ? step - 1 : last - step;
  const id = (step: number, node: string | null) =>
    node === null ? `${step}:end` : `${step}:node:${node}`;

  const MORE = "more";
  const TARGET = "target";
  const SINGLE = "single";
  const idAfter = (step: number, node: string | null) =>
    !target
      ? id(step + 1, node)
      : node === null
        ? TARGET
        : node === MORE_STEPS
          ? MORE
          : id(step + 1, node);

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
  for (const { step, source, target: next, sessions } of flows) {
    // Later sources are what comes next in the step before them.
    if (step === 1) add(step, source, sessions);
    if (!target || (next !== null && next !== MORE_STEPS))
      add(step + 1, next, sessions);
  }
  const reached = new Map<number, number>();
  for (const { step, node, sessions } of nodes.values())
    if (node !== null) reached.set(step, (reached.get(step) ?? 0) + sessions);
  if (target)
    reached.set(
      targetStep,
      target.single +
        flows
          .filter(({ step }) => step === 1)
          .reduce((sum, { sessions }) => sum + sessions, 0),
    );
  const sums = new Map<string, number>();
  for (const { node, sessions } of nodes.values())
    if (node) sums.set(node, (sums.get(node) ?? 0) + sessions);
  const colors = compositionColors(
    [...sums].sort((a, b) => b[1] - a[1]).map(([value]) => ({ value })),
  );

  const rank = (node: string | null) =>
    node === null ? 2 : node === OTHER_NODE ? 1 : 0;
  const extra = (key: string, step: number, label: string, color: string) => ({
    id: key,
    column: columnOf(step),
    label,
    color,
  });
  const link = (
    near: string,
    far: string,
    sessions: number,
    of = sessions,
  ) => ({
    ...(direction === "forward"
      ? { source: near, target: far }
      : { source: far, target: near }),
    value: sessions,
    details: describe(sessions, of),
  });
  const shown = [...nodes]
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
    }));
  const stepOf = (column: number) =>
    direction === "forward" ? column + 1 : last - column;
  const choices = new Map<string, PathDiagramNode>();
  for (const { id: key, column, label } of shown) {
    const { step, node } = nodes.get(key)!;
    if (node !== OTHER_NODE)
      choices.set(key, { node, position: { step, node }, column, label });
  }
  if (target) {
    choices.set(TARGET, {
      node: target.node,
      position: null,
      column: columnOf(targetStep),
      label: labels.node(target.node),
    });
    // Only the target, so there is no second step.
    choices.set(SINGLE, {
      node: null,
      position: { step: 2, node: null },
      column: columnOf(1),
      label: labels.single,
    });
  }
  const all = [
    ...shown,
    ...(target?.single ? [extra(SINGLE, 1, labels.single, muted(30))] : []),
    ...(hidden ? [extra(MORE, moreStep, labels.more, muted(55))] : []),
    ...(target && last
      ? [
          extra(
            TARGET,
            targetStep,
            labels.node(target.node),
            "var(--color-foreground)",
          ),
        ]
      : []),
  ];
  return {
    nodes: all.map((node) => ({ ...node, selectable: choices.has(node.id) })),
    choices,
    links: [
      ...flows.map(({ step, source, target: next, sessions }) =>
        link(
          id(step, source),
          idAfter(step, next),
          sessions,
          nodes.get(id(step, source))?.sessions,
        ),
      ),
      ...(target?.single ? [link(SINGLE, TARGET, target.single)] : []),
      ...(hidden ? [link(MORE, TARGET, hidden)] : []),
    ],
    columnLabels: Array.from({ length: last }, (_, column) => {
      const step = stepOf(column);
      if (!target || step <= inner) return labels.step(step);
      return step === targetStep ? labels.target : "";
    }),
    columnSessions: Array.from({ length: last }, (_, column) => {
      const step = stepOf(column);
      return hidden && step === moreStep ? null : (reached.get(step) ?? 0);
    }),
  };
}

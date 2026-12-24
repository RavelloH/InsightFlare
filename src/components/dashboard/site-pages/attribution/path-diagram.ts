import type {
  SankeyChartLink,
  SankeyChartNode,
} from "@insightflare/product-ui/charts";

import {
  ATTRIBUTION_PATH_STEPS,
  type AttributionFlow,
} from "@/lib/attribution/paths";

const EARLIER = "earlier";
const OTHER = "other";
const CONVERSION = "conversion";

export interface PathDiagramLabels {
  readonly channel: (value: string) => string;
  /** Channels without a colour of their own, added up. */
  readonly other: string;
  readonly earlier: string;
  readonly conversion: string;
  /** The heading of a session, counted back from the conversion. */
  readonly position: (position: number) => string;
}

export interface PathDiagram {
  readonly nodes: readonly SankeyChartNode[];
  readonly links: readonly SankeyChartLink[];
  readonly columnLabels: readonly string[];
}

/**
 * One column for each session before the conversion, which is the last column.
 * A path with fewer sessions starts further to the right. The channels have
 * the order and colours of the trend chart.
 */
export function createPathDiagram(
  flows: readonly AttributionFlow[],
  colors: ReadonlyMap<string, string>,
  labels: PathDiagramLabels,
  describe: (conversions: number, gross: bigint) => SankeyChartLink["details"],
): PathDiagram {
  const columns = Math.max(0, ...flows.map(({ position }) => position));
  const slot = (value: string | null) =>
    value === null ? EARLIER : colors.has(value) ? `value:${value}` : OTHER;
  const id = (position: number, value: string | null) =>
    position === 0 ? CONVERSION : `${position}:${slot(value)}`;

  const links = new Map<
    string,
    { source: string; target: string; value: number; gross: bigint }
  >();
  for (const flow of flows) {
    const source = id(flow.position, flow.source);
    const target = id(flow.position - 1, flow.target);
    const key = JSON.stringify([source, target]);
    const link = links.get(key) ?? { source, target, value: 0, gross: 0n };
    link.value += flow.conversions;
    link.gross += BigInt(flow.grossMinor);
    links.set(key, link);
  }

  const nodes = Array.from({ length: columns }, (_, column) => {
    const position = columns - column;
    const node = (key: string, label: string, color: string) => ({
      id: `${position}:${key}`,
      column,
      label,
      color,
    });
    return position > ATTRIBUTION_PATH_STEPS
      ? [
          node(
            EARLIER,
            labels.earlier,
            "color-mix(in oklab, var(--muted-foreground) 45%, transparent)",
          ),
        ]
      : [
          ...[...colors].map(([value, color]) =>
            node(`value:${value}`, labels.channel(value), color),
          ),
          node(OTHER, labels.other, "var(--muted-foreground)"),
        ];
  }).flat();
  return {
    nodes: columns
      ? [
          ...nodes,
          {
            id: CONVERSION,
            column: columns,
            label: labels.conversion,
            color: "var(--color-foreground)",
          },
        ]
      : [],
    links: [...links.values()].map(({ gross, ...link }) => ({
      ...link,
      details: describe(link.value, gross),
    })),
    columnLabels: columns
      ? [
          ...Array.from({ length: columns }, (_, column) =>
            labels.position(columns - column),
          ),
          "",
        ]
      : [],
  };
}

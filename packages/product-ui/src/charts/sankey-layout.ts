/** Geometry of the Sankey chart, apart from how it is drawn. */

export interface SankeyLayoutNode {
  readonly id: string;
  /** From left to right, starting at 0. */
  readonly column: number;
}

export interface SankeyLayoutLink {
  readonly source: string;
  readonly target: string;
  readonly value: number;
}

export interface SankeyBox {
  readonly width: number;
  readonly height: number;
  readonly nodeWidth: number;
  /** Between two nodes of a column. */
  readonly gap: number;
  /** Room for the label of a node that is lower than its text. */
  readonly labelHeight: number;
}

export interface PlacedSankeyNode {
  readonly id: string;
  readonly column: number;
  readonly value: number;
  readonly x: number;
  readonly y: number;
  readonly height: number;
}

export interface PlacedSankeyLink {
  /** Position in the given links. */
  readonly index: number;
  readonly source: string;
  readonly target: string;
  /** The middle of the band. */
  readonly path: string;
  readonly width: number;
}

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);
const round = (value: number) => Math.round(value * 100) / 100;

/**
 * Nodes keep the given order in their column, so that the same item is found at
 * a similar place in every column. All columns share one scale: the largest
 * one at which the fullest column still fits.
 */
export function layoutSankey(
  nodes: readonly SankeyLayoutNode[],
  links: readonly SankeyLayoutLink[],
  { width, height, nodeWidth, gap, labelHeight }: SankeyBox,
): {
  readonly nodes: readonly PlacedSankeyNode[];
  readonly links: readonly PlacedSankeyLink[];
} {
  const total = (id: string, end: "source" | "target") =>
    sum(links.flatMap((link) => (link[end] === id ? [link.value] : [])));
  // What starts or ends at a node counts too, so take the larger side.
  const valued = nodes
    .map((node) => ({
      ...node,
      value: Math.max(total(node.id, "source"), total(node.id, "target")),
    }))
    .filter(({ value }) => value > 0);
  if (!valued.length) return { nodes: [], links: [] };

  const count = Math.max(...valued.map(({ column }) => column)) + 1;
  const columns = Array.from({ length: count }, (_, column) =>
    valued.filter((node) => node.column === column),
  );
  const fullest = Math.max(...columns.map((column) => column.length));
  const slot = Math.max(
    0,
    Math.min(labelHeight, (height - gap * (fullest - 1)) / fullest),
  );
  const heightAt = (column: (typeof columns)[number], scale: number) =>
    sum(column.map(({ value }) => Math.max(slot, value * scale))) +
    gap * Math.max(0, column.length - 1);
  let scale = 0;
  let above =
    height /
    Math.max(...columns.map((column) => sum(column.map((node) => node.value))));
  // The height only grows with the scale, so halving finds the largest one.
  for (let step = 0; step < 40; step += 1) {
    const middle = (scale + above) / 2;
    if (columns.every((column) => heightAt(column, middle) <= height))
      scale = middle;
    else above = middle;
  }

  const placed = columns.flatMap((column, index) => {
    let top = (height - heightAt(column, scale)) / 2;
    return column.map((node): PlacedSankeyNode => {
      const own = node.value * scale;
      const room = Math.max(slot, own);
      const y = top + (room - own) / 2;
      top += room + gap;
      return {
        ...node,
        x: count > 1 ? (index * (width - nodeWidth)) / (count - 1) : 0,
        y,
        height: own,
      };
    });
  });

  const byId = new Map(placed.map((node) => [node.id, node]));
  const bands = links.flatMap((link, index) => {
    const source = byId.get(link.source);
    const target = byId.get(link.target);
    return source && target && link.value > 0
      ? [{ index, source, target, width: link.value * scale }]
      : [];
  });
  // Bands leave and reach a node in the order of their other ends.
  const middles = (end: "source" | "target") => {
    const other = end === "source" ? "target" : "source";
    const used = new Map<string, number>();
    return new Map(
      [...bands]
        .sort((a, b) => a[other].y - b[other].y || a.index - b.index)
        .map((band) => {
          const { id, y } = band[end];
          const start = used.get(id) ?? 0;
          used.set(id, start + band.width);
          return [band.index, y + start + band.width / 2] as const;
        }),
    );
  };
  const from = middles("source");
  const to = middles("target");
  return {
    nodes: placed,
    links: bands.map(({ index, source, target, width: band }) => {
      const x0 = round(source.x + nodeWidth);
      const x1 = round(target.x);
      const y0 = round(from.get(index)!);
      const y1 = round(to.get(index)!);
      const bend = round((x0 + x1) / 2);
      return {
        index,
        source: source.id,
        target: target.id,
        path: `M${x0},${y0}C${bend},${y0} ${bend},${y1} ${x1},${y1}`,
        width: band,
      };
    }),
  };
}

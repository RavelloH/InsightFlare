/** Props-only overlay: no data fetching, state or analytics-domain changes. */
export interface ChartAnnotation {
  readonly id: string;
  readonly occurredAt: number;
  readonly title: string;
  readonly description?: string;
}
export interface AnnotationPlotRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}
export interface AnnotationMark {
  readonly x: number;
  readonly items: readonly ChartAnnotation[];
}

/** Locate the displayed categorical bucket by its exclusive end, including downsampled chunks. */
export function annotationBucketIndex(
  ends: readonly number[],
  timestamp: number,
): number {
  let low = 0,
    high = ends.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (timestamp < ends[mid]) high = mid;
    else low = mid + 1;
  }
  return low < ends.length ? low : -1;
}

export function layoutAnnotationMarks(
  annotations: readonly ChartAnnotation[],
  range: { from: number; to: number },
  plot: AnnotationPlotRect,
  coordinate: (timestamp: number) => number | undefined,
  minGap = 14,
): AnnotationMark[] {
  if (plot.width <= 0 || plot.height <= 0 || range.from >= range.to) return [];
  const projected = annotations
    .flatMap((item) => {
      if (item.occurredAt < range.from || item.occurredAt >= range.to)
        return [];
      const x = coordinate(item.occurredAt);
      return x !== undefined &&
        Number.isFinite(x) &&
        x >= plot.left &&
        x <= plot.left + plot.width
        ? [{ x, item }]
        : [];
    })
    .sort(
      (a, b) =>
        a.x - b.x ||
        a.item.occurredAt - b.item.occurredAt ||
        (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0),
    );
  const result: { x: number; items: ChartAnnotation[] }[] = [];
  for (const { x, item } of projected) {
    const previous = result.at(-1);
    if (previous && x - previous.x < minGap) previous.items.push(item);
    else result.push({ x, items: [item] });
  }
  return result;
}

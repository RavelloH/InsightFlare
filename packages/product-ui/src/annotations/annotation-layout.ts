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

export interface AnnotationLabelPlacement {
  readonly labelOnLeft: boolean;
  readonly showLabel: boolean;
}

const DEFAULT_MIN_GAP = 14;
const NARROW_PLOT_WIDTH = 360;
const NARROW_PLOT_MIN_GAP = 20;
const ANNOTATION_LABEL_OFFSET = 4;
const ANNOTATION_LABEL_THICKNESS = 16;
const ANNOTATION_LABEL_GAP = 2;

export function layoutAnnotationMarks(
  annotations: readonly ChartAnnotation[],
  range: { from: number; to: number },
  plot: AnnotationPlotRect,
  coordinate: (timestamp: number) => number | undefined,
  minGap?: number,
): AnnotationMark[] {
  if (plot.width <= 0 || plot.height <= 0 || range.from >= range.to) return [];
  const resolvedMinGap =
    minGap ??
    (plot.width < NARROW_PLOT_WIDTH ? NARROW_PLOT_MIN_GAP : DEFAULT_MIN_GAP);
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
    if (previous && x - previous.x < resolvedMinGap) previous.items.push(item);
    else result.push({ x, items: [item] });
  }
  return result;
}

/**
 * Compute side and visibility for rotated vertical annotation labels so opposing
 * left/right-facing labels and tightly spaced marks never overlap.
 */
export function layoutAnnotationLabels(
  marks: readonly AnnotationMark[],
  plot: AnnotationPlotRect,
): AnnotationLabelPlacement[] {
  const plotRight = plot.left + plot.width;
  const occupied: Array<{ left: number; right: number }> = [];

  return marks.map((mark) => {
    const labelOnLeft =
      mark.x + ANNOTATION_LABEL_OFFSET + ANNOTATION_LABEL_THICKNESS > plotRight;
    const left = labelOnLeft
      ? mark.x - ANNOTATION_LABEL_OFFSET - ANNOTATION_LABEL_THICKNESS
      : mark.x + ANNOTATION_LABEL_OFFSET;
    const right = labelOnLeft
      ? mark.x - ANNOTATION_LABEL_OFFSET
      : mark.x + ANNOTATION_LABEL_OFFSET + ANNOTATION_LABEL_THICKNESS;

    const fitsPlot = left >= plot.left && right <= plotRight;
    const collides = occupied.some(
      (band) =>
        left < band.right + ANNOTATION_LABEL_GAP &&
        right + ANNOTATION_LABEL_GAP > band.left,
    );
    const showLabel = fitsPlot && !collides;
    if (showLabel) occupied.push({ left, right });
    return { labelOnLeft, showLabel };
  });
}

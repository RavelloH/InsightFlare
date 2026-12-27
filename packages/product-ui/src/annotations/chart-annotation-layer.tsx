import { memo, useEffect, useMemo, useState } from "react";
import { TooltipProvider } from "@insightflare/ui/tooltip";

import {
  annotationBucketIndex,
  type AnnotationPlotRect,
  type ChartAnnotation,
  layoutAnnotationLabels,
  layoutAnnotationMarks,
} from "./annotation-layout";
import {
  annotationAccessibleLabel,
  AnnotationTooltip,
} from "./annotation-tooltip";

interface CategoryScale {
  (value: number): number | undefined;
  bandwidth?: () => number;
}
interface Props {
  annotations: readonly ChartAnnotation[];
  range: { from: number; to: number };
  categories?: readonly number[];
  bucketEnds?: readonly number[];
  bucketStarts?: readonly number[];
  numeric?: boolean;
  formatTime?: (timestamp: number) => string;
  offset?: AnnotationPlotRect;
  xAxisMap?: Record<string, { scale?: CategoryScale }>;
}

/** Recharts Customized supplies the true plot offset and category scale. */
export const ChartAnnotationLayer = memo(function ChartAnnotationLayer({
  annotations,
  range,
  categories,
  bucketEnds,
  bucketStarts,
  numeric,
  formatTime,
  offset,
  xAxisMap,
}: Props) {
  const scale = xAxisMap?.["0"]?.scale;
  const marks = useMemo(() => {
    if (!offset || !scale) return [];
    if (numeric)
      return layoutAnnotationMarks(annotations, range, offset, (time) =>
        scale(time),
      );
    if (!categories || !bucketEnds || categories.length !== bucketEnds.length)
      return [];
    const bandwidth = scale.bandwidth?.() ?? 0;
    return layoutAnnotationMarks(annotations, range, offset, (time) => {
      const index = annotationBucketIndex(bucketEnds, time);
      if (index < 0 || (bucketStarts && time < bucketStarts[index]))
        return undefined;
      const x = scale(categories[index]);
      return x === undefined ? undefined : x + bandwidth / 2;
    });
  }, [
    annotations,
    range,
    categories,
    bucketEnds,
    bucketStarts,
    numeric,
    offset,
    scale,
  ]);
  const hasMarks = Boolean(offset && marks.length);
  const [revealReady, setRevealReady] = useState(false);
  useEffect(() => {
    if (!hasMarks || revealReady) return;
    // Let the chart commit and paint before beginning the reveal. On a busy
    // first render, a CSS animation attached on mount can finish offscreen.
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => setRevealReady(true));
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      cancelAnimationFrame(secondFrame);
    };
  }, [hasMarks, revealReady]);
  if (!offset || marks.length === 0) return null;
  const maxCharacters = Math.max(0, Math.floor((offset.height - 10) / 10));
  const labelPlacements = layoutAnnotationLabels(marks, offset);
  return (
    <TooltipProvider>
      <g
        className="text-muted-foreground"
        data-chart-annotations="true"
        data-annotation-reveal-ready={revealReady ? "true" : "false"}
      >
        {marks.map((mark, index) => {
          const first = mark.items[0];
          const { labelOnLeft, showLabel } = labelPlacements[index] ?? {
            labelOnLeft: mark.x + 16 > offset.left + offset.width,
            showLabel: true,
          };
          const suffix =
            mark.items.length > 1 ? " +" + (mark.items.length - 1) : "";
          const characters = Array.from(first.title);
          const budget = Math.max(0, maxCharacters - suffix.length);
          const label =
            (characters.length > budget
              ? characters.slice(0, Math.max(0, budget - 1)).join("") + "\u2026"
              : first.title) + suffix;
          return (
            <AnnotationTooltip
              key={first.id}
              items={mark.items}
              formatTime={formatTime}
              side="top"
            >
              <g
                data-annotation-count={mark.items.length}
                data-annotation-trigger=""
                tabIndex={0}
                role="img"
                aria-label={annotationAccessibleLabel(mark.items, formatTime)}
                className="cursor-default outline-none focus-visible:underline [&:focus-visible>line[data-annotation-line]]:stroke-[1.5]"
              >
                <line
                  data-annotation-line=""
                  x1={mark.x}
                  x2={mark.x}
                  y1={offset.top}
                  y2={offset.top + offset.height}
                  stroke="currentColor"
                  strokeOpacity={0.65}
                  strokeDasharray="3 4"
                  pointerEvents="none"
                />
                {/* Invisible hit target; wide enough for touch taps while preserving plot interactions. */}
                <line
                  x1={mark.x}
                  x2={mark.x}
                  y1={offset.top}
                  y2={offset.top + offset.height}
                  stroke="transparent"
                  strokeWidth={12}
                  pointerEvents="stroke"
                />
                {maxCharacters >= 4 && showLabel ? (
                  <g
                    transform={`translate(${mark.x + (labelOnLeft ? -4 : 4)},${offset.top + 3}) rotate(90)`}
                  >
                    <text
                      fill="currentColor"
                      fontSize={10}
                      dominantBaseline={
                        labelOnLeft ? "text-before-edge" : "text-after-edge"
                      }
                      className="select-none"
                      pointerEvents="all"
                    >
                      {label}
                    </text>
                  </g>
                ) : null}
              </g>
            </AnnotationTooltip>
          );
        })}
      </g>
    </TooltipProvider>
  );
});

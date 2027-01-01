import { RiBarChartBoxLine } from "@remixicon/react";

import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import {
  P3_PRESET_IDS,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";

const paths = {
  metric: "M3 7h14M3 13h14M8 3 6 17M14 3l-2 14",
  "metric-list": "M6 5h11M6 10h11M6 15h11M3 5h.01M3 10h.01M3 15h.01",
  gauge: "M3 14a7 7 0 1 1 14 0M10 12l4-4M9 14h2",
  bullet: "M3 6h14v8H3zM3 9h8v2H3zM13 5v10",
  progress: "M3 7h14v6H3zM3 7h8v6",
  line: "M3 16h14M3 12l4-3 3 2 7-6",
  area: "M3 16h14V7l-4 4-3-1-7 6Z",
  "time-bar": "M3 16h14M5 15V9h2v6m3 0V5h2v10m3 0v-4h2v4",
  combo: "M3 16h14M6 15v-3m4 3V9m4 6v-5M4 9l4-4 4 2 5-4",
  "range-band": "M3 8l4-3 5 2 5-3M3 14l4-4 5 3 5-3M3 11l4-3 5 2 5-3",
  bump: "M4 6h3l6 8h3M4 14h3l6-8h3M3 10h14",
  "category-bar": "M4 3v14M4 5h10v2H4m0 2h13v2H4m0 2h6v2H4",
  dumbbell: "M5 6h9m-6 7h8M4 6h.01M15 6h.01M7 13h.01M17 13h.01",
  lollipop: "M3 4v12M3 6h11M3 10h7M3 14h13M14 6h.01M10 10h.01M16 14h.01",
  "diverging-bar": "M10 3v14m0-12H4v2h6m0 2h7v2h-7m0 2H7v2h3",
  "range-bar": "M3 16h14M6 13V7h3v6zm6-3V4h3v6z",
  waterfall: "M3 16h14m-13-1V8h3v7m3-6V5h3v4m2 6V7h2v8M7 8h3m3 0h2",
  pareto: "M3 16h14M4 15V8h3v7m3 0v-5h3v5m2 0v-3h2v3M4 7l5-3 8-1",
  radar:
    "m10 3 7 4v6l-7 4-7-4V7l7-4Zm0 0v14M3 7l14 6M17 7 3 13m7-8 4 4-3 5-4-3 3-6Z",
  pie: "M10 3v7h7a7 7 0 1 1-7-7Zm2 0a6 6 0 0 1 5 5h-5z",
  donut: "M10 3a7 7 0 1 0 7 7 7 7 0 0 0-7-7Zm0 4a3 3 0 1 0 3 3 3 3 0 0 0-3-3Z",
  "ratio-bar": "M3 7h14v6H3zM8 7v6m5-6v6",
  waffle: "M3 3h14v14H3zM8 3v14m4-14v14M3 8h14M3 12h14",
  treemap: "M3 3h14v14H3zM3 11h8M11 3v14m0-8h6",
  sunburst:
    "M10 3a7 7 0 1 0 7 7 7 7 0 0 0-7-7Zm0 4a3 3 0 1 0 3 3 3 3 0 0 0-3-3Zm0-4v4m3 3h4M5 15l3-3",
  icicle: "M3 4h14v3H3zM3 9h9v3H3zm11 0h3v3h-3zM3 14h5v2H3Zm7 0h2v2h-2",
  mosaic: "M3 3h14v14H3zM8 3v14m4-14v14M3 8h5m0 5h4m0-6h5",
  histogram: "M3 16h14m-13-1v-4h3V8h3V4h2v6h3v2h2v3",
  "box-plot": "M3 10h3m8 0h3M6 6h8v8H6zM10 6v8M3 8v4m14-4v4",
  cdf: "M3 16h14M3 16V3m2 10h4V9h4V6h4V3",
  density: "M3 16h14M3 14c3 1 4-5 6-7s4 4 8 5",
  "histogram-2d":
    "M3 16h14M3 16V3m2 6h3v3H5zm4-4h3v3H9zm0 8h3v3H9zm4-4h3v3h-3z",
  scatter: "M3 16h14M3 16V3m3 9h.01m3 2h.01m1-7h.01m3 4h.01m3-6h.01",
  bubble:
    "M3 16h14M3 16V3m4 7a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm6-6a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm2 6a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z",
  heatmap: "M3 3h14v14H3zM3 8h14m-14 4h14M8 3v14m4-14v14m1-12h3m-11 9h2",
  "bubble-matrix":
    "M3 3h14v14H3zM10 3v14M3 10h14M6 6h.01M13 12a1 1 0 1 0 0 2 1 1 0 0 0 0-2",
  "calendar-heatmap":
    "M3 5h14v12H3zM3 8h14M6 3v3m8-3v3M6 11h.01m4 0h.01m4 0h.01m-8 3h.01m4 0h.01m4 0h.01",
  "geo-map":
    "M10 3a7 7 0 1 0 7 7 7 7 0 0 0-7-7ZM3 10h14M10 3c-4 4-4 10 0 14 4-4 4-10 0-14Z",
  funnel: "M3 4h14l-5 6v5l-4 2v-7Z",
  retention: "M3 14h11a3 3 0 0 0 0-6H7m2-3L6 8l3 3m6 0 3 3-3 3",
  table: "M3 4h14v12H3zM3 8h14M3 12h14M7 4v12m5-12v12",
  "pivot-table": "M3 4h14v12H3zM3 8h14M7 4v12m2-5h6m-2-2 2 2-2 2",
  text: "M4 5h12M10 5v12M7 17h6",
  step: "M3 16h14M4 13h4V8h4v3h5V6",
  streamgraph:
    "M3 9c5-1 4-4 8-3s3 3 6 2M3 12c4-2 6 1 10 0s3-2 4-2M3 14c5-2 6 2 10 0l4-1",
  slope: "M4 14l12-8M4 7l12 6M4 5v10m12-10v10",
  violin: "M10 3v14M10 3c-1 3-5 4-5 8 0 2 3 3 5 6m0-14c1 3 5 4 5 8 0 2-3 3-5 6",
} as const satisfies Record<PresetId, string>;

const headers = new Map(
  P3_PRESET_IDS.map(
    (id) =>
      [
        id,
        ({ className }: { readonly className?: string }) => (
          <CanvasPresetGlyph preset={id} className={className} />
        ),
      ] as const,
  ),
);
export function canvasPresetHeaderGlyph(id: PresetId) {
  return headers.get(id);
}

export function CanvasPresetGlyph({
  preset,
  className = "size-4 shrink-0",
}: {
  readonly preset: PresetId;
  readonly className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 20 20"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[preset]} />
    </svg>
  );
}

/** The card's chart glyph, the same one the chart list shows. */
export function canvasHeaderIcon(card: Pick<DashboardCardV2, "visualization">) {
  const id =
    card.visualization.mode === "preset"
      ? card.visualization.presetId
      : card.visualization.presetHint;
  if (id === "metric" || id === "metric-list" || id === "text") return null;
  return (id && canvasPresetHeaderGlyph(id)) || RiBarChartBoxLine;
}

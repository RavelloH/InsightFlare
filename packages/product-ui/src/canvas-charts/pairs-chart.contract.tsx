import {
  type ComponentFixture,
  defineComponentContract,
} from "@insightflare/ui/contracts";

import {
  CanvasPairsChart,
  type CanvasPairsChartProps,
  type CanvasPairsRow,
  type CanvasPairsScene,
} from "./pairs-chart";
import { canvasValueAxis } from "./plot-kit";

const PRIMARY = "var(--chart-1)";
const NEUTRAL = "var(--muted-foreground)";
const COMPARISON = "var(--chart-4)";
const format = (value: number) => value.toLocaleString("en-US");

const PAGES: readonly (readonly [string, number, number])[] = [
  ["/pricing", 1840, 2310],
  ["/docs/getting-started", 1520, 1460],
  ["/blog/release-notes", 960, 1380],
  ["/features", 870, 1020],
  ["/changelog", 410, 560],
];

function rows(paired: boolean): CanvasPairsRow[] {
  return PAGES.map(([label, before, after]) => {
    const a = before;
    const b = paired ? after : 0;
    return {
      key: label,
      label,
      a,
      b,
      range: [Math.min(a, b), Math.max(a, b)],
      color: PRIMARY,
      tip: {
        title: label,
        rows: paired
          ? [
              { label: "Last week", value: format(a), color: NEUTRAL },
              { label: "This week", value: format(b), color: PRIMARY },
            ]
          : [{ label: "Views", value: format(a), color: PRIMARY }],
      },
    };
  });
}

function scene(mode: CanvasPairsScene["mode"]): CanvasPairsScene {
  const paired = mode !== "lollipop";
  const values = PAGES.flatMap(([, before, after]) =>
    paired ? [before, after] : [before],
  );
  return {
    mode,
    primary: PRIMARY,
    neutral: NEUTRAL,
    comparison: COMPARISON,
    rows: rows(paired),
    axis: canvasValueAxis([0, Math.max(...values)], 5, false),
    format,
    sides: ["Last week", "This week"],
    paired,
    unitName: "Views",
    shown: [PAGES.length, PAGES.length],
  };
}

const legend = [
  { key: "before", label: "Last week", color: NEUTRAL },
  { key: "after", label: "This week", color: PRIMARY },
];

export const canvasPairsChartFixtures = [
  {
    id: "canvas-pairs.dumbbell",
    title: "Dumbbell",
    description: "Two measures per row, joined by a stem.",
    presentation: { kind: "axis", axis: "mode", value: "dumbbell" },
    props: {
      scene: scene("dumbbell"),
      showAxes: true,
      legend,
      more: 0,
    },
  },
  {
    id: "canvas-pairs.slope",
    title: "Slope",
    description: "Each row as a line from its before to its after value.",
    presentation: { kind: "axis", axis: "mode", value: "slope" },
    props: {
      scene: scene("slope"),
      showAxes: true,
      legend: [],
      more: 0,
    },
  },
  {
    id: "canvas-pairs.lollipop",
    title: "Lollipop",
    description: "One measure per row as a dot on a stem.",
    presentation: { kind: "axis", axis: "mode", value: "lollipop" },
    props: {
      scene: scene("lollipop"),
      showAxes: true,
      legend: [],
      more: 0,
    },
  },
  {
    id: "canvas-pairs.range-bar",
    title: "Range bar",
    description: "A bar spanning each row's lower and upper value.",
    presentation: { kind: "axis", axis: "mode", value: "range-bar" },
    props: {
      scene: scene("range-bar"),
      showAxes: true,
      legend: [],
      more: 0,
    },
  },
] as const satisfies readonly ComponentFixture<CanvasPairsChartProps>[];

export const canvasPairsChartContract =
  defineComponentContract<CanvasPairsChartProps>({
    id: "canvas-pairs",
    title: "Canvas pairs chart",
    category: "Product UI / Analytics",
    categoryId: "product-analytics",
    description:
      "A props-only Canvas card chart: slope, dumbbell, lollipop and range bar over one row per category. Unstable entry point.",
    fixtures: canvasPairsChartFixtures,
    render: (props) => (
      <div className="flex h-72 w-full min-w-0 flex-col">
        <CanvasPairsChart {...props} />
      </div>
    ),
  });

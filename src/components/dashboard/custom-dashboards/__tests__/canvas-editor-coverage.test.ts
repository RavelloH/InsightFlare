import { expect, it } from "vitest";

import { hasCanvasRecipe } from "@/components/dashboard/custom-dashboards/canvas-editor-model";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { P3_PRESETS } from "@/lib/custom-dashboards/contract/visualization-v2";

import { showcaseCardCases } from "./canvas-showcase-cases";

/**
 * E0 baseline for "every showcase card can be built in the editor".
 * Until the field lenses exist (E3) this is a static approximation: it lists
 * the config features a card uses and flags those the editor has no control
 * for. Each list here may only shrink; E3 replaces this file with a real
 * construct-from-blank test.
 */

/** Config features the editor (55de07eb) cannot set from any control. */
const NO_CONTROL = new Set([
  "option:zeroBaseline",
  "option:waffleCells",
  "option:threshold",
  "option:trend",
  "option:legacyPalette",
  "override:axis",
  "override:lineStyle",
  "override:polarity",
  "override:color",
  "source:sites",
  "context:operandFilterDsl",
  "fixed.param:basis",
  "fixed.param:statistic",
  "fixed.param:granularity",
  "fixed.param:startEvent",
  "fixed.param:returnEvent",
  "explore.stat:histogram_2d",
  "explore.stat:edges",
  "explore.visit:statistics",
  "transform:formula.multiInput",
  "spec.mark:arc",
  "spec.mark:tick",
  "spec.mark:symbol",
  "spec.mark:path",
  "spec.layer:color",
  "spec.layer:reference",
  "spec.scale:domain",
  "spec:specialized",
]);

function features(card: DashboardCardV2): string[] {
  const out = new Set<string>();
  const visual = card.visualization;
  if (visual.mode === "preset") {
    for (const [key, value] of Object.entries(visual.options ?? {}))
      if (value !== undefined) out.add(`option:${key}`);
    for (const override of visual.overrides ?? [])
      for (const [key, value] of Object.entries(override.style))
        if (value !== undefined) out.add(`override:${key}`);
  } else {
    for (const layer of visual.layers) {
      out.add(`spec.mark:${layer.mark}`);
      if (layer.color) out.add("spec.layer:color");
      if (layer.reference) out.add("spec.layer:reference");
    }
    for (const scale of visual.scales ?? [])
      if (scale.domain) out.add("spec.scale:domain");
    if (visual.specialized) out.add("spec:specialized");
  }
  for (const query of card.queries) {
    out.add(`source:${query.source.type}`);
    if (query.context.operandFilterDsl) out.add("context:operandFilterDsl");
    if (query.kind === "fixed" || query.kind === "realtime") {
      for (const [key, value] of Object.entries(query.semanticParams ?? {}))
        if (value !== undefined && key !== "dimension")
          out.add(`fixed.param:${key}`);
    }
    if (query.kind === "explore") {
      const definition = query.definition as {
        source: string;
        statistics?: { operation?: string; kind?: string; edges?: unknown }[];
      };
      for (const statistic of definition.statistics ?? []) {
        const kind = statistic.operation ?? statistic.kind;
        if (kind === "histogram_2d") out.add("explore.stat:histogram_2d");
        if (statistic.edges) out.add("explore.stat:edges");
      }
      if (definition.source === "visit" && definition.statistics?.length)
        out.add("explore.visit:statistics");
    }
  }
  for (const transform of card.transforms)
    if (transform.kind === "formula" && transform.inputs.length > 1)
      out.add("transform:formula.multiInput");
  return [...out].sort();
}

/** Showcase cards that use features without a control (E0 baseline). */
const KNOWN_CONSTRUCTION_GAPS: Record<string, string[]> = {
  combo: ["override:axis"],
  waffle: ["option:waffleCells"],
  histogram: ["explore.stat:edges"],
  cdf: ["explore.stat:edges"],
  density: ["explore.stat:edges"],
  "histogram-2d": ["explore.stat:edges", "explore.stat:histogram_2d"],
  retention: ["fixed.param:granularity"],
  metric_sparkline: ["option:trend"],
  metric_area: ["option:trend"],
  gauge_threshold: ["option:threshold"],
  bullet_threshold: ["option:threshold"],
  progress_threshold: ["option:threshold"],
  "line_zero-baseline": ["option:zeroBaseline"],
  waffle_50: ["option:waffleCells"],
  density_violin: ["explore.stat:edges"],
  "density_violin-single": ["explore.stat:edges"],
  retention_error: ["fixed.param:granularity"],
  line_two_compare: ["override:axis"],
  line_three_compare: ["override:axis"],
  "metric-list_polarity": ["override:polarity"],
  "time-bar_two_compare": ["override:axis"],
  area_two_compare: ["override:axis"],
  "line_line-styles": ["override:axis", "override:lineStyle"],
  "line_legacy-palette": ["option:legacyPalette", "override:axis"],
  "time-bar_legacy-palette": ["option:legacyPalette", "override:axis"],
  line_colours: ["override:axis", "override:color"],
  lollipop_colour: ["override:color"],
  "time-bar_colour": ["override:color"],
  area_colour: ["override:color"],
  histogram_series: ["explore.stat:edges"],
  density_group: ["explore.stat:edges"],
  "v1:Website overview:0:metric": ["option:legacyPalette", "option:trend"],
  "v1:Website overview:1:metric": ["option:legacyPalette", "option:trend"],
  "v1:Website overview:2:metric": ["option:legacyPalette", "option:trend"],
  "v1:Website overview:3:metric": ["option:legacyPalette", "option:trend"],
  "v1:Website overview:4:metric": ["option:legacyPalette", "option:trend"],
  "v1:Website overview:5:metric": ["option:legacyPalette", "option:trend"],
  "v1:Website overview:6:time-bar": ["option:legacyPalette"],
  "v1:Website overview:7:ranking": ["option:legacyPalette"],
  "v1:Website overview:8:ranking": ["option:legacyPalette"],
  "v1:Website overview:9:ranking": ["option:legacyPalette"],
  "v1:Website overview:10:ranking": ["option:legacyPalette"],
  "v1:Website overview:11:ratio-bar": ["option:legacyPalette"],
  "v1:Website overview:12:donut": ["option:legacyPalette"],
  "v1:Website overview:13:ranking": ["option:legacyPalette"],
  "v1:Conversions:0:metric": [
    "fixed.param:basis",
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Conversions:1:metric": [
    "fixed.param:basis",
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Conversions:2:metric": [
    "fixed.param:basis",
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Conversions:3:metric": [
    "fixed.param:basis",
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Conversions:4:metric": [
    "fixed.param:basis",
    "option:legacyPalette",
    "option:trend",
    "override:polarity",
    "transform:formula.multiInput",
  ],
  "v1:Conversions:5:metric": [
    "fixed.param:basis",
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Conversions:6:funnel": ["option:legacyPalette"],
  "v1:Conversions:7:area": ["fixed.param:basis", "option:legacyPalette"],
  "v1:Conversions:8:line": ["fixed.param:basis", "option:legacyPalette"],
  "v1:Conversions:9:time-bar": ["fixed.param:basis", "option:legacyPalette"],
  "v1:Conversions:10:time-bar": ["option:legacyPalette"],
  "v1:Conversions:11:ranking": ["option:legacyPalette"],
  "v1:Conversions:12:donut": ["option:legacyPalette"],
  "v1:Store vs. corporate site:0:line": ["option:legacyPalette"],
  "v1:Store vs. corporate site:1:line": ["option:legacyPalette"],
  "v1:Store vs. corporate site:2:line": ["option:legacyPalette"],
  "v1:Store vs. corporate site:3:line": ["option:legacyPalette"],
  "v1:Store vs. corporate site:4:line": ["option:legacyPalette"],
  "v1:Store vs. corporate site:5:category-bar": ["option:legacyPalette"],
  "v1:Store vs. corporate site:6:category-bar": ["option:legacyPalette"],
  "v1:Store vs. corporate site:7:category-bar": ["option:legacyPalette"],
  "v1:Store vs. corporate site:8:category-bar": ["option:legacyPalette"],
  "v1:Store vs. corporate site:9:category-bar": ["option:legacyPalette"],
  "v1:Store vs. corporate site:10:category-bar": ["option:legacyPalette"],
  "v1:Web Vitals:0:metric": [
    "fixed.param:statistic",
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Web Vitals:1:metric": [
    "fixed.param:statistic",
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Web Vitals:2:metric": [
    "fixed.param:statistic",
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Web Vitals:3:metric": [
    "fixed.param:statistic",
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Web Vitals:4:metric": [
    "fixed.param:statistic",
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Web Vitals:5:metric": [
    "fixed.param:statistic",
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Web Vitals:6:line": ["fixed.param:statistic", "option:legacyPalette"],
  "v1:Web Vitals:7:line": ["fixed.param:statistic", "option:legacyPalette"],
  "v1:Web Vitals:8:line": ["fixed.param:statistic", "option:legacyPalette"],
  "v1:Web Vitals:9:line": ["fixed.param:statistic", "option:legacyPalette"],
  "v1:Web Vitals:10:line": ["fixed.param:statistic", "option:legacyPalette"],
  "v1:Web Vitals:11:line": ["fixed.param:statistic", "option:legacyPalette"],
  "v1:Web Vitals:12:line": ["fixed.param:statistic", "option:legacyPalette"],
  "v1:Web Vitals:13:ratio-bar": ["option:legacyPalette"],
  "v1:Engagement:0:metric": ["option:legacyPalette", "option:trend"],
  "v1:Engagement:1:metric": ["option:legacyPalette", "option:trend"],
  "v1:Engagement:2:metric": [
    "option:legacyPalette",
    "option:trend",
    "override:polarity",
    "transform:formula.multiInput",
  ],
  "v1:Engagement:3:metric": ["option:legacyPalette", "option:trend"],
  "v1:Engagement:4:metric": ["option:legacyPalette", "option:trend"],
  "v1:Engagement:5:metric": ["option:legacyPalette", "option:trend"],
  "v1:Engagement:6:retention": [
    "fixed.param:granularity",
    "option:legacyPalette",
  ],
  "v1:Engagement:7:ranking": ["option:legacyPalette"],
  "v1:Engagement:8:ranking": ["option:legacyPalette"],
  "v1:Engagement:9:time-bar": ["option:legacyPalette"],
  "v1:Engagement:10:line": ["option:legacyPalette"],
  "v1:Engagement:11:line": ["option:legacyPalette"],
  "v1:Engagement:12:line": ["option:legacyPalette"],
  "v1:Engagement:13:ranking": ["option:legacyPalette"],
  "v1:Newsroom content:0:metric": ["option:legacyPalette", "option:trend"],
  "v1:Newsroom content:1:metric": ["option:legacyPalette", "option:trend"],
  "v1:Newsroom content:2:metric": ["option:legacyPalette", "option:trend"],
  "v1:Newsroom content:3:metric": ["option:legacyPalette", "option:trend"],
  "v1:Newsroom content:4:metric": ["option:legacyPalette", "option:trend"],
  "v1:Newsroom content:5:metric": ["option:legacyPalette", "option:trend"],
  "v1:Newsroom content:6:table": ["option:legacyPalette"],
  "v1:Newsroom content:7:ranking": ["option:legacyPalette"],
  "v1:Newsroom content:8:ranking": ["option:legacyPalette"],
  "v1:Newsroom content:9:ranking": ["option:legacyPalette"],
  "v1:Newsroom content:10:time-bar": ["option:legacyPalette"],
  "v1:Newsroom content:11:heatmap": ["option:legacyPalette"],
  "v1:Newsroom content:12:line": ["option:legacyPalette"],
  "v1:Newsroom content:13:ratio-bar": ["option:legacyPalette"],
  "v1:Newsroom readers by place:0:metric": [
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Newsroom readers by place:1:metric": [
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Newsroom readers by place:2:metric": [
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Newsroom readers by place:3:metric": [
    "option:legacyPalette",
    "option:trend",
  ],
  "v1:Newsroom readers by place:4:ratio-bar": ["option:legacyPalette"],
  "v1:Newsroom readers by place:5:geo-map": ["option:legacyPalette"],
  "v1:Newsroom readers by place:6:ranking": ["option:legacyPalette"],
  "v1:Newsroom readers by place:7:ranking": ["option:legacyPalette"],
  "v1:Newsroom readers by place:8:ranking": ["option:legacyPalette"],
  "v1:Newsroom readers by place:9:ranking": ["option:legacyPalette"],
  "v1:Newsroom readers by place:10:time-bar": ["option:legacyPalette"],
  "v1:Newsroom readers by place:11:ranking": ["option:legacyPalette"],
  "v1:Newsroom readers by place:12:ranking": ["option:legacyPalette"],
  "v1:Store today:0:metric": ["option:legacyPalette", "option:trend"],
  "v1:Store today:1:metric": ["option:legacyPalette", "option:trend"],
  "v1:Store today:2:metric": ["option:legacyPalette", "option:trend"],
  "v1:Store today:3:metric": ["option:legacyPalette", "option:trend"],
  "v1:Store today:4:metric": ["option:legacyPalette", "option:trend"],
  "v1:Store today:5:metric": ["option:legacyPalette", "option:trend"],
  "v1:Store today:6:time-bar": ["option:legacyPalette"],
  "v1:Store today:7:ranking": ["option:legacyPalette"],
  "v1:Store today:8:ranking": ["option:legacyPalette"],
  "v1:Store today:9:ranking": ["option:legacyPalette"],
  "v1:Store today:10:ranking": ["option:legacyPalette"],
  "v1:Store today:11:donut": ["option:legacyPalette"],
  "v1:Store today:12:ratio-bar": ["option:legacyPalette"],
  "v1:Store today:13:ranking": ["option:legacyPalette"],
  "v1:Store today:14:ranking": ["option:legacyPalette"],
  "v1:Team overview:0:metric": ["option:legacyPalette", "option:trend"],
  "v1:Team overview:1:metric": ["option:legacyPalette", "option:trend"],
  "v1:Team overview:2:metric": ["option:legacyPalette", "option:trend"],
  "v1:Team overview:3:metric": ["option:legacyPalette", "option:trend"],
  "v1:Team overview:4:metric": ["option:legacyPalette", "option:trend"],
  "v1:Team overview:5:metric": ["option:legacyPalette", "option:trend"],
  "v1:Team overview:6:table": ["option:legacyPalette"],
  "v1:Team overview:7:time-bar": ["option:legacyPalette"],
  "v1:Team overview:8:time-bar": ["option:legacyPalette"],
  "v1:Team overview:9:donut": ["option:legacyPalette"],
  "v1:Team overview:10:ratio-bar": ["option:legacyPalette"],
  "v1:Store acquisition:0:metric": ["option:legacyPalette", "option:trend"],
  "v1:Store acquisition:1:metric": ["option:legacyPalette", "option:trend"],
  "v1:Store acquisition:2:metric": ["option:legacyPalette", "option:trend"],
  "v1:Store acquisition:3:metric": ["option:legacyPalette", "option:trend"],
  "v1:Store acquisition:4:metric": ["option:legacyPalette", "option:trend"],
  "v1:Store acquisition:5:metric": [
    "option:legacyPalette",
    "option:trend",
    "override:polarity",
    "transform:formula.multiInput",
  ],
  "v1:Store acquisition:6:table": ["option:legacyPalette"],
  "v1:Store acquisition:7:ranking": ["option:legacyPalette"],
  "v1:Store acquisition:8:ranking": ["option:legacyPalette"],
  "v1:Store acquisition:9:time-bar": ["option:legacyPalette"],
  "v1:Store acquisition:10:donut": ["option:legacyPalette"],
  "v1:Store acquisition:11:ranking": ["option:legacyPalette"],
  "v1:Store acquisition:12:ratio-bar": ["option:legacyPalette"],
  "v1:Store acquisition:13:line": ["option:legacyPalette"],
  "v1:Audience & devices:0:metric": ["option:legacyPalette", "option:trend"],
  "v1:Audience & devices:1:metric": ["option:legacyPalette", "option:trend"],
  "v1:Audience & devices:2:metric": ["option:legacyPalette", "option:trend"],
  "v1:Audience & devices:3:metric": ["option:legacyPalette", "option:trend"],
  "v1:Audience & devices:4:metric": ["option:legacyPalette", "option:trend"],
  "v1:Audience & devices:5:metric": ["option:legacyPalette", "option:trend"],
  "v1:Audience & devices:6:table": ["option:legacyPalette"],
  "v1:Audience & devices:7:ranking": ["option:legacyPalette"],
  "v1:Audience & devices:8:ranking": ["option:legacyPalette"],
  "v1:Audience & devices:9:ranking": ["option:legacyPalette"],
  "v1:Audience & devices:10:ratio-bar": ["option:legacyPalette"],
  "v1:Audience & devices:11:time-bar": ["option:legacyPalette"],
  "v1:Audience & devices:12:line": [
    "context:operandFilterDsl",
    "option:legacyPalette",
    "override:polarity",
    "transform:formula.multiInput",
  ],
  "v1:Audience & devices:13:ranking": ["option:legacyPalette"],
};

it("every showcase card uses only features the editor can set", () => {
  const gaps: Record<string, string[]> = {};
  for (const item of showcaseCardCases()) {
    const missing = features(item.card).filter((key) => NO_CONTROL.has(key));
    if (missing.length) gaps[item.id] = missing;
  }
  expect(gaps).toEqual(KNOWN_CONSTRUCTION_GAPS);
});

/** Presets the editor cannot start with fitting example data (E0 baseline). */
const KNOWN_PRESETS_WITHOUT_START: string[] = [
  "gauge",
  "bullet",
  "progress",
  "range-band",
  "bump",
  "diverging-bar",
  "range-bar",
  "waterfall",
  "histogram",
  "box-plot",
  "cdf",
  "density",
  "histogram-2d",
  "funnel",
  "retention",
  "text",
];

it("every preset can start from example data that fits it", () => {
  expect(
    P3_PRESETS.map((preset) => preset.id).filter((id) => !hasCanvasRecipe(id)),
  ).toEqual(KNOWN_PRESETS_WITHOUT_START);
});

import { expect, it } from "vitest";

import { hasCanvasRecipe } from "@/components/dashboard/custom-dashboards/canvas-editor-model";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import {
  compileCanvasVisualization,
  P3_PRESETS,
} from "@/lib/custom-dashboards/contract/visualization-v2";

import { showcaseCardCases } from "./canvas-showcase-cases";

/**
 * E0 baseline for "every showcase card can be built in the editor".
 * Until the field lenses exist (E3) this is a static approximation: it lists
 * the config features a card uses and flags those the editor has no control
 * for. Each list here may only shrink; E3 replaces this file with a real
 * construct-from-blank test.
 */

/** Config features the editor cannot set from any control. Options are
 * covered by the preset declarations (E1); `legacyPalette` is written only
 * by the V1 migration, whose cards are not built from blank. */
const NO_CONTROL = new Set([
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
  histogram: ["explore.stat:edges"],
  cdf: ["explore.stat:edges"],
  density: ["explore.stat:edges"],
  "histogram-2d": ["explore.stat:edges", "explore.stat:histogram_2d"],
  retention: ["fixed.param:granularity"],
  density_violin: ["explore.stat:edges"],
  "density_violin-single": ["explore.stat:edges"],
  retention_error: ["fixed.param:granularity"],
  line_two_compare: ["override:axis"],
  line_three_compare: ["override:axis"],
  "metric-list_polarity": ["override:polarity"],
  "time-bar_two_compare": ["override:axis"],
  area_two_compare: ["override:axis"],
  "line_line-styles": ["override:axis", "override:lineStyle"],
  "line_legacy-palette": ["override:axis"],
  "time-bar_legacy-palette": ["override:axis"],
  line_colours: ["override:axis", "override:color"],
  lollipop_colour: ["override:color"],
  "time-bar_colour": ["override:color"],
  area_colour: ["override:color"],
  histogram_series: ["explore.stat:edges"],
  density_group: ["explore.stat:edges"],
};

it("every showcase card uses only features the editor can set", () => {
  const gaps: Record<string, string[]> = {};
  for (const item of showcaseCardCases()) {
    // V1-migrated cards are produced by the migration, not by editing.
    if (item.id.startsWith("v1:")) continue;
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

it("every showcase card compiles against its preset declaration", () => {
  const problems: Record<string, string[]> = {};
  for (const item of showcaseCardCases()) {
    const compiled = compileCanvasVisualization(
      item.card.visualization,
      item.size,
    );
    if (!compiled.ok)
      problems[item.id] = compiled.issues.map(
        (issue) => issue.path.join(".") + " " + issue.code,
      );
  }
  expect(problems).toEqual({});
});

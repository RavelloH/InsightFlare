import {
  cloneElement,
  type ComponentType,
  isValidElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as ChartModule from "@insightflare/ui/chart";
import { expect, it, vi } from "vitest";

// Static rendering cannot measure: charts get a fixed 640×360 box, so the
// marks are actually drawn and compared.
vi.mock("@insightflare/ui/chart", async (importOriginal) => {
  const actual = await importOriginal<typeof ChartModule>();
  return {
    ...actual,
    // Its context comes from the container this replaces.
    ChartTooltipContent: () => null,
    ChartContainer: ({ children }: { children: ReactNode }) => (
      <div data-slot="chart">
        {isValidElement(children)
          ? cloneElement(
              children as React.ReactElement<{
                width?: number;
                height?: number;
              }>,
              {
                width: 640,
                height: 360,
              },
            )
          : children}
      </div>
    ),
  };
});

import { CanvasBasicPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-basic";
import { CanvasCartesianPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-cartesian";
import { CanvasSpatialPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-spatial";
import type { CanvasPlotProps } from "@/components/dashboard/custom-dashboards/canvas-render";
import { buildCanvasViewModel } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  type CanvasOptionKey,
  type CanvasPreset,
  type CanvasPresetOptions,
  compileCanvasVisualization,
  getCanvasPreset,
  P3_PRESETS,
  presetOptionKeys,
  presetSupportsOption,
  type RenderFamily,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { readDemoCanvasCardData } from "@/lib/demo/runtime/canvas-card-data";
import { getMessages } from "@/lib/i18n/messages";

import {
  type ShowcaseCardCase,
  showcaseCardCases,
} from "./canvas-showcase-cases";

/**
 * The option contract: every option a preset declares, every field style
 * it says it draws, and a numeric field's format visibly change what the chart renders on real
 * Demo data. An option that changes nothing must not be declared.
 */
const NOW = Date.parse("2026-12-16T16:00:00Z");
const messages = getMessages("en");
const UNSUPPORTED = messages.customDashboards.card.unsupported;
const PLOTS: Partial<Record<RenderFamily, ComponentType<CanvasPlotProps>>> = {
  cartesian: CanvasCartesianPlot,
  matrix: CanvasSpatialPlot,
  calendar: CanvasSpatialPlot,
  hierarchy: CanvasSpatialPlot,
  content: CanvasBasicPlot,
  metric: CanvasBasicPlot,
  radial: CanvasBasicPlot,
  table: CanvasBasicPlot,
};
/** Edited elsewhere (the text card). */
const NOT_STYLE: ReadonlySet<CanvasOptionKey> = new Set(["text"]);
const TRIALS: Record<string, readonly unknown[]> = {
  trend: ["off", "sparkline", "area"],
  orientation: ["horizontal", "vertical"],
  stack: ["stacked", "percent", "grouped", "none"],
  labels: ["always", "auto"],
  legend: ["hide", "show"],
  range: [
    { min: 0, max: 1e9 },
    { min: 0, max: 1 },
  ],
  target: [1, 1e9],
  zeroBaseline: [true],
  interpolation: ["monotone", "linear"],
  shading: ["hide", "show"],
  displayLimit: [1, 2],
  waffleCells: [20, 100],
  threshold: [
    [{ value: 1, color: { kind: "semanticRole", role: "threshold-bad" } }],
  ],
};

function render(
  card: DashboardCardV2,
  datasets: Parameters<typeof buildCanvasViewModel>[1],
  size: CardSize,
) {
  const model = buildCanvasViewModel(card.visualization, datasets, [], size);
  const Plot = PLOTS[model.family];
  if (!Plot) return null;
  return {
    issues: model.issues,
    html: renderToStaticMarkup(
      <Plot model={model} size={size} locale="en" messages={messages} />,
    ),
  };
}

it("every declared option and field style changes the rendered chart", async () => {
  // Every showcase card of each preset (defaults and option variants), so an
  // option is tried on data where it applies (a metric's trend needs a
  // trend field).
  const byPreset = new Map<string, ShowcaseCardCase[]>();
  for (const item of showcaseCardCases()) {
    if (item.id.startsWith("v1:")) continue;
    const visual = item.card.visualization;
    if (visual.mode !== "preset") continue;
    byPreset.set(visual.presetId, [
      ...(byPreset.get(visual.presetId) ?? []),
      item,
    ]);
  }
  // check -> "effect" | "noEffect" | "untestable"
  const results = new Map<
    string,
    Map<string, "effect" | "noEffect" | "untestable">
  >();
  const record = (
    presetId: string,
    check: string,
    outcome: "effect" | "noEffect" | "untestable",
  ) => {
    const map = results.get(presetId) ?? new Map();
    const previous = map.get(check);
    if (previous === "effect") return;
    if (previous === "noEffect" && outcome === "untestable") return;
    map.set(check, outcome);
    results.set(presetId, map);
  };
  for (const preset of P3_PRESETS as readonly CanvasPreset[]) {
    if (!PLOTS[preset.family]) continue;
    const size: CardSize = preset.allowedSizes.includes("bigCube")
      ? "bigCube"
      : preset.defaultSize;
    const checks = [
      ...presetOptionKeys(preset)
        .filter((key) => !NOT_STYLE.has(key))
        .map((key) => "option:" + key),
      ...(preset.fieldStyles ?? []).map((style) => "style:" + style),
    ];
    for (const check of checks) record(preset.id, check, "untestable");
    for (const item of byPreset.get(preset.id) ?? []) {
      const card = item.card;
      const visual = card.visualization;
      if (visual.mode !== "preset") continue;
      const read = await readDemoCanvasCardData({
        config: item.config,
        card,
        nowMs: NOW,
      });
      const base = render(card, read.datasets, size);
      if (!base || base.issues.length) continue;
      const tryVariants = (
        check: string,
        variants: readonly DashboardCardV2[],
      ) => {
        for (const variant of variants) {
          if (!compileCanvasVisualization(variant.visualization, size).ok)
            continue;
          const result = render(variant, read.datasets, size);
          if (!result || result.issues.length) continue;
          // Drawing nothing ("unsupported") is not the option working.
          if (
            result.html.includes(UNSUPPORTED) &&
            !base.html.includes(UNSUPPORTED)
          ) {
            record(preset.id, check, "noEffect");
            continue;
          }
          record(
            preset.id,
            check,
            result.html !== base.html ? "effect" : "noEffect",
          );
          if (result.html !== base.html) return;
        }
      };
      for (const key of presetOptionKeys(preset)) {
        if (NOT_STYLE.has(key)) continue;
        const values = (TRIALS[key] ?? []).filter(
          (value) =>
            presetSupportsOption(preset, key, value) &&
            JSON.stringify(value) !== JSON.stringify(visual.options[key]),
        );
        tryVariants(
          "option:" + key,
          values.map((value) => ({
            ...card,
            visualization: {
              ...visual,
              options: {
                ...visual.options,
                [key]: value,
              } as CanvasPresetOptions,
            },
          })),
        );
      }
      const numeric = Object.values(visual.bindings)
        .flat()
        .find((ref) =>
          read.datasets
            .find((dataset) => dataset.id === ref.datasetId)
            ?.columns.some(
              (column) =>
                column.id === ref.fieldId &&
                ["integer", "number", "decimal"].includes(column.type),
            ),
        );
      if (!numeric) continue;
      // Every chart writes its numbers in the field's chosen format.
      const formatted = {
        ...card,
        visualization: {
          ...visual,
          overrides: [
            ...visual.overrides.filter(
              (entry) =>
                entry.ref.datasetId !== numeric.datasetId ||
                entry.ref.fieldId !== numeric.fieldId,
            ),
            { ref: numeric, style: { format: "percent" } },
          ],
        },
      } as DashboardCardV2;
      if (!results.get(preset.id)?.has("style:format"))
        record(preset.id, "style:format", "untestable");
      tryVariants("style:format", [formatted]);
      for (const style of preset.fieldStyles ?? []) {
        const value =
          style === "axis"
            ? "right"
            : style === "lineStyle"
              ? "dash"
              : { kind: "seriesSlot", slot: 3 };
        tryVariants("style:" + style, [
          {
            ...card,
            visualization: {
              ...visual,
              overrides: [
                ...visual.overrides.filter(
                  (entry) =>
                    entry.ref.datasetId !== numeric.datasetId ||
                    entry.ref.fieldId !== numeric.fieldId,
                ),
                { ref: numeric, style: { [style]: value } },
              ],
            },
          } as DashboardCardV2,
        ]);
      }
    }
  }
  const noEffect: Record<string, string[]> = {};
  const untestable: Record<string, string[]> = {};
  for (const [presetId, checks] of results)
    for (const [check, outcome] of checks) {
      if (outcome === "noEffect") (noEffect[presetId] ??= []).push(check);
      if (outcome === "untestable") (untestable[presetId] ??= []).push(check);
    }
  expect({ noEffect, untestable }).toEqual({
    noEffect: KNOWN_NO_EFFECT,
    untestable: KNOWN_UNTESTABLE,
  });
}, 600_000);

/** Declared but not drawn (E5 baseline): each entry must be fixed or undeclared. */
const KNOWN_NO_EFFECT: Record<string, string[]> = {};
/** No showcase data makes the option valid; covered by unit tests instead. */
const KNOWN_UNTESTABLE: Record<string, string[]> = {};

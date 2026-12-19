import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { RiAddLine, RiCloseLine } from "@remixicon/react";

import type { ColumnRef, DatasetColumn } from "@/lib/analytics/dataset";
import {
  CANVAS_RENDER_LIMITS,
  getCanvasPreset,
  presetVisualizationSchema,
  specVisualizationSchema,
  type VisualizationV2,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

import {
  type CanvasChoice,
  canvasChoiceLabel,
  canvasCopy,
} from "./canvas-editor-copy";

type Preset = Extract<VisualizationV2, { mode: "preset" }>;
type Spec = Extract<VisualizationV2, { mode: "spec" }>;
type Layer = Spec["layers"][number];
const axisOptions = ["left", "right"];
const marks = [
  "line",
  "bar",
  "area",
  "point",
  "rect",
  "rule",
  "band",
  "text",
] as const;
const scales = [
  "linear",
  "log",
  "symlog",
  "sqrt",
  "time",
  "band",
  "point",
  "ordinal",
  "threshold",
  "quantize",
  "quantile",
] as const;
const isNumber = (column: DatasetColumn) =>
  ["integer", "decimal", "number"].includes(column.type);
const token = (ref: ColumnRef) => JSON.stringify([ref.datasetId, ref.fieldId]);
type Field = { readonly datasetId: string; readonly column: DatasetColumn };

function Picker({
  label,
  value,
  choices,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly choices: readonly (string | { value: string; label: string })[];
  readonly onChange: (value: string) => void;
}) {
  return (
    <Label className="grid gap-1.5">
      <span>{label}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {choices.map((raw) => {
            const choice =
              typeof raw === "string" ? { value: raw, label: raw } : raw;
            return (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
    </Label>
  );
}

export function CanvasPresetControls({
  visual,
  locale,
  onChange,
}: {
  readonly visual: Preset;
  readonly locale: Locale;
  readonly onChange: (visual: Preset) => void;
}) {
  const options = visual.options;
  const preset = getCanvasPreset(visual.presetId);
  const cartesian = preset?.family === "cartesian";
  const set = (patch: Partial<Preset["options"]>) => {
    const result = presetVisualizationSchema.safeParse({
      ...visual,
      options: { ...options, ...patch },
    });
    if (result.success) onChange(result.data);
  };
  const stackable = [
    "line",
    "area",
    "time-bar",
    "combo",
    "category-bar",
  ].includes(visual.presetId);
  const curved = ["line", "area", "combo"].includes(visual.presetId);
  // Value labels render on the chart-library plots only.
  const labelled =
    ["line", "area", "time-bar", "combo"].includes(visual.presetId) ||
    (visual.presetId === "category-bar" &&
      options.orientation !== "horizontal");
  // Charts of many categories can show just the first few: with the query
  // sorted, those are the biggest.
  const limited =
    visual.presetId !== "text" &&
    ["comparison", "composition", "content"].includes(preset?.category ?? "");
  const mentionsTarget = ["gauge", "bullet", "progress"].includes(
    visual.presetId,
  );
  const choices = (values: readonly CanvasChoice[]) =>
    values.map((value) => ({
      value,
      label: canvasChoiceLabel(value, locale),
    }));
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Picker
        label={canvasCopy(locale, "legend")}
        value={options.legend ?? "auto"}
        choices={choices(["auto", "show", "hide"])}
        onChange={(legend) => {
          if (legend === "auto" || legend === "show" || legend === "hide")
            set({ legend });
        }}
      />
      {labelled ? (
        <Picker
          label={canvasCopy(locale, "labels")}
          value={options.labels ?? "auto"}
          choices={choices(["auto", "always", "never"])}
          onChange={(labels) => {
            if (labels === "auto" || labels === "always" || labels === "never")
              set({ labels });
          }}
        />
      ) : null}
      {cartesian ? (
        <Picker
          label={canvasCopy(locale, "orientation")}
          value={options.orientation ?? "vertical"}
          choices={choices(["horizontal", "vertical"])}
          onChange={(orientation) => {
            if (orientation === "horizontal" || orientation === "vertical")
              set({ orientation });
          }}
        />
      ) : null}
      {stackable ? (
        <Picker
          label={canvasCopy(locale, "stack")}
          value={options.stack ?? "none"}
          choices={choices([
            "none",
            "grouped",
            "stacked",
            "percent",
            ...(visual.presetId === "area" ? (["stream"] as const) : []),
          ])}
          onChange={(stack) => {
            if (
              stack === "none" ||
              stack === "grouped" ||
              stack === "stacked" ||
              stack === "percent" ||
              stack === "stream"
            )
              set({ stack });
          }}
        />
      ) : null}
      {curved ? (
        <Picker
          label={canvasCopy(locale, "interpolation")}
          value={options.interpolation ?? "linear"}
          choices={choices(["linear", "step", "monotone"])}
          onChange={(interpolation) => {
            if (
              interpolation === "linear" ||
              interpolation === "step" ||
              interpolation === "monotone"
            )
              set({ interpolation });
          }}
        />
      ) : null}
      {visual.presetId === "density" ? (
        <Picker
          label={canvasCopy(locale, "densityLayout")}
          value={options.densityLayout ?? "curve"}
          choices={choices(["curve", "violin"])}
          onChange={(densityLayout) => {
            if (densityLayout === "curve" || densityLayout === "violin")
              set({ densityLayout });
          }}
        />
      ) : null}
      {visual.presetId === "dumbbell" ? (
        <Picker
          label={canvasCopy(locale, "pairLayout")}
          value={options.pairLayout ?? "dumbbell"}
          choices={choices(["dumbbell", "slope"])}
          onChange={(pairLayout) => {
            if (pairLayout === "dumbbell" || pairLayout === "slope")
              set({ pairLayout });
          }}
        />
      ) : null}
      {limited ? (
        <Picker
          label={canvasCopy(locale, "displayLimit")}
          value={options.displayLimit ? String(options.displayLimit) : "none"}
          choices={[
            { value: "none", label: canvasCopy(locale, "unlimited") },
            ...[5, 10, 20, 50, 100].map((value) => ({
              value: String(value),
              label: String(value),
            })),
          ]}
          onChange={(value) =>
            set({ displayLimit: value === "none" ? undefined : Number(value) })
          }
        />
      ) : null}
      {mentionsTarget ? (
        <Label className="grid gap-1.5">
          <span>{canvasCopy(locale, "target")}</span>
          <Input
            type="number"
            inputMode="decimal"
            value={options.target ?? ""}
            onChange={(event) => {
              set({
                target:
                  event.target.value === ""
                    ? undefined
                    : Number(event.target.value),
              });
            }}
          />
        </Label>
      ) : null}
      {visual.presetId === "gauge" || visual.presetId === "bullet" ? (
        <div className="grid grid-cols-2 gap-2">
          <Label className="grid gap-1.5">
            <span>{canvasCopy(locale, "minimum")}</span>
            <Input
              type="number"
              inputMode="decimal"
              defaultValue={options.range?.min ?? ""}
              onBlur={(event) => {
                if (event.target.value !== "") {
                  const min = Number(event.target.value);
                  set({ range: { min, max: options.range?.max ?? min + 1 } });
                }
              }}
            />
          </Label>
          <Label className="grid gap-1.5">
            <span>{canvasCopy(locale, "maximum")}</span>
            <Input
              type="number"
              inputMode="decimal"
              defaultValue={options.range?.max ?? ""}
              onBlur={(event) => {
                if (event.target.value !== "") {
                  const max = Number(event.target.value);
                  set({ range: { min: options.range?.min ?? max - 1, max } });
                }
              }}
            />
          </Label>
        </div>
      ) : null}
    </div>
  );
}

function firstBinding(visual: Preset, ...roles: string[]) {
  for (const role of roles) {
    const ref = visual.bindings[role]?.[0];
    if (ref) return ref;
  }
  return undefined;
}
export function makeCanvasSpec(visual: Preset): Spec | null {
  if (getCanvasPreset(visual.presetId)?.family !== "cartesian") return null;
  const x = firstBinding(visual, "time", "x", "category", "bin");
  const y = firstBinding(visual, "value", "y", "weight", "frequency");
  const mark =
    visual.presetId === "area"
      ? "area"
      : visual.presetId === "time-bar" || visual.presetId === "category-bar"
        ? "bar"
        : visual.presetId === "scatter" || visual.presetId === "bubble"
          ? "point"
          : "line";
  return specVisualizationSchema.parse({
    mode: "spec",
    specVersion: 1,
    coordinate: "cartesian",
    presetHint: visual.presetId,
    overrides: visual.overrides,
    layers: [
      {
        id: newEditorId("layer-"),
        mark,
        channels: { ...(x ? { x } : {}), ...(y ? { y } : {}) },
      },
    ],
  });
}

export function CanvasSpecControls({
  visual,
  locale,
  fields,
  datasetLabel = (id) => id,
  onChange,
}: {
  readonly visual: Spec;
  readonly locale: Locale;
  readonly fields: readonly Field[];
  readonly datasetLabel?: (datasetId: string) => string;
  readonly onChange: (visual: Spec) => void;
}) {
  const copy = (name: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, name);
  const messages: AppMessages = getRuntimeMessages(locale);
  const spec = messages.customDashboards.canvas.spec;
  const named = <K extends keyof typeof spec>(
    group: K,
    values: readonly string[],
  ) =>
    values.map((value) => ({
      value,
      label:
        (spec[group] as Readonly<Record<string, string | undefined>>)[value] ??
        value,
    }));
  const manyDatasets = new Set(fields.map((field) => field.datasetId)).size > 1;
  if (visual.coordinate !== "cartesian") return null;
  const localChoice = (eligible: readonly Field[]) => [
    { value: "none", label: copy("none") },
    ...eligible.map(({ datasetId, column }) => ({
      value: token({ datasetId, fieldId: column.id }),
      label: manyDatasets
        ? `${datasetLabel(datasetId)} · ${column.label}`
        : column.label,
    })),
  ];
  const refFor = (value: string) => {
    const field = fields.find(
      ({ datasetId, column }) =>
        token({ datasetId, fieldId: column.id }) === value,
    );
    return field
      ? { datasetId: field.datasetId, fieldId: field.column.id }
      : undefined;
  };
  const patchLayer = (id: string, f: (layer: Layer) => Layer) =>
    onChange({
      ...visual,
      layers: visual.layers.map((layer) =>
        layer.id === id ? f(layer) : layer,
      ),
    });
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={visual.layers.length >= CANVAS_RENDER_LIMITS.layers}
          onClick={() =>
            onChange({
              ...visual,
              layers: [
                ...visual.layers,
                {
                  id: newEditorId("layer-"),
                  mark: "line",
                  axis: "left",
                  channels: {},
                },
              ],
            })
          }
        >
          <RiAddLine />
          {copy("layers")}
        </Button>
        <Picker
          label={copy("facet")}
          value={
            visual.composition.kind === "facet"
              ? token(visual.composition.by)
              : "none"
          }
          choices={localChoice(
            fields.filter(({ column }) => column.role === "dimension"),
          )}
          onChange={(value) => {
            const by = refFor(value);
            onChange({
              ...visual,
              composition: by
                ? {
                    kind: "facet",
                    by,
                    visible: CANVAS_RENDER_LIMITS.visibleFacets,
                  }
                : { kind: "single" },
            });
          }}
        />
        <Picker
          label={copy("interaction")}
          value={visual.interaction.selection}
          choices={named("interaction", ["none", "category", "range"])}
          onChange={(value) => {
            if (value === "none" || value === "category" || value === "range")
              onChange({
                ...visual,
                interaction: {
                  ...visual.interaction,
                  selection: value,
                  crossFilter: value !== "none",
                },
              });
          }}
        />
      </div>
      {visual.layers.map((layer, index) => (
        <div key={layer.id} className="grid gap-2 border border-border p-2">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-medium">
              {copy("layers")} {index + 1}
            </span>
            <Button
              variant="ghost"
              size="icon-xs"
              type="button"
              aria-label={copy("remove")}
              onClick={() =>
                onChange({
                  ...visual,
                  layers: visual.layers.filter(({ id }) => id !== layer.id),
                })
              }
            >
              <RiCloseLine />
            </Button>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <Picker
              label={copy("mark")}
              value={layer.mark}
              choices={named("marks", marks)}
              onChange={(mark) => {
                const selected = marks.find((item) => item === mark);
                if (selected)
                  patchLayer(layer.id, (previous) => ({
                    ...previous,
                    mark: selected,
                  }));
              }}
            />
            <Picker
              label={copy("axis")}
              value={layer.axis}
              choices={named("axes", axisOptions)}
              onChange={(axis) => {
                if (axis === "left" || axis === "right")
                  patchLayer(layer.id, (previous) => ({ ...previous, axis }));
              }}
            />
            {(["x", "y", "x2", "y2", "series", "color", "size"] as const).map(
              (channel) => {
                const ref = layer.channels[channel];
                const choices = localChoice(
                  fields.filter(({ column }) =>
                    channel === "y" || channel === "y2" || channel === "size"
                      ? isNumber(column)
                      : channel === "series"
                        ? column.role === "dimension"
                        : true,
                  ),
                );
                const value = ref ? token(ref) : "none";
                const existing = choices.some(
                  (choice) => choice.value === value,
                );
                return (
                  <Picker
                    key={channel}
                    label={named("channels", [channel])[0]!.label}
                    value={value}
                    choices={
                      existing
                        ? choices
                        : [...choices, { value, label: ref?.fieldId ?? value }]
                    }
                    onChange={(value) => {
                      const next = refFor(value);
                      patchLayer(layer.id, (previous) => ({
                        ...previous,
                        channels: { ...previous.channels, [channel]: next },
                      }));
                    }}
                  />
                );
              },
            )}
          </div>
        </div>
      ))}
      <div className="grid gap-2 sm:grid-cols-3">
        {(["x", "left", "right"] as const).map((axis) => (
          <Picker
            key={axis}
            label={`${copy("scale")} · ${named("axes", [axis])[0]!.label}`}
            value={
              visual.scales.find((scale) => scale.axis === axis)?.type ?? "none"
            }
            choices={named("scales", ["none", ...scales])}
            onChange={(type) => {
              const selected = scales.find((item) => item === type);
              const remaining = visual.scales.filter(
                (scale) => scale.axis !== axis,
              );
              onChange({
                ...visual,
                scales: selected
                  ? [...remaining, { axis, type: selected }]
                  : remaining,
              });
            }}
          />
        ))}
      </div>
    </div>
  );
}

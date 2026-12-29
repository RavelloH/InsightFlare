import { type ReactNode, useState } from "react";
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
  type CanvasOptionKey,
  getCanvasPreset,
  presetOptionKeys,
  presetOptionValues,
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
  canvasRoleLabel,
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
    <Label className="grid content-start gap-1.5">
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

const ENUM_OPTION_VALUES = {
  trend: ["area", "sparkline", "off"],
  orientation: ["vertical", "horizontal"],
  stack: ["none", "grouped", "stacked", "percent", "stream"],
  labels: ["auto", "always", "never"],
  legend: ["auto", "show", "hide"],
  interpolation: ["linear", "step", "monotone"],
  densityLayout: ["curve", "violin"],
  projection: ["flat", "globe"],
  pairLayout: ["dumbbell", "slope"],
  shading: ["show", "hide"],
} as const satisfies Partial<Record<CanvasOptionKey, readonly CanvasChoice[]>>;
type EnumOption = keyof typeof ENUM_OPTION_VALUES;
const isEnumOption = (key: CanvasOptionKey): key is EnumOption =>
  Object.hasOwn(ENUM_OPTION_VALUES, key);
/** Options the editor never shows: set by another section. */
const UNLISTED_OPTIONS: ReadonlySet<CanvasOptionKey> = new Set(["text"]);
const THRESHOLD_ROLES = [
  "threshold-good",
  "threshold-warn",
  "threshold-bad",
] as const;
const THRESHOLD_CHOICES = {
  "threshold-good": "thresholdGood",
  "threshold-warn": "thresholdWarn",
  "threshold-bad": "thresholdBad",
} as const satisfies Record<(typeof THRESHOLD_ROLES)[number], CanvasChoice>;

function NumberOption({
  label,
  value,
  min,
  max,
  placeholder,
  disabled,
  hint,
  onChange,
}: {
  readonly label: string;
  readonly value: number | undefined;
  readonly min?: number;
  readonly max?: number;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  /** Why the box cannot be typed in. */
  readonly hint?: string;
  readonly onChange: (value: number | undefined) => void;
}) {
  return (
    <Label className="grid content-start gap-1.5">
      <span>{label}</span>
      <Input
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        placeholder={placeholder}
        disabled={disabled}
        value={value ?? ""}
        onChange={(event) => {
          const raw = event.target.value;
          if (raw === "") return onChange(undefined);
          const next = Number(raw);
          if (Number.isFinite(next)) onChange(next);
        }}
      />
      {hint ? (
        <span className="text-xs text-muted-foreground">{hint}</span>
      ) : null}
    </Label>
  );
}

type Range = NonNullable<Preset["options"]["range"]>;
const rangeText = (range: Range | undefined) => ({
  min: range ? String(range.min) : "",
  max: range ? String(range.max) : "",
});
const boxValue = (text: string) => (text === "" ? undefined : Number(text));

/**
 * The two ends of a range, typed independently. The boxes hold a draft that is
 * saved once both read as min < max (or both are empty), so a half-typed
 * number never rewrites the other end. Leaving the pair with an unusable
 * draft puts the saved range back.
 */
function RangeOption({
  range,
  locale,
  onChange,
}: {
  readonly range: Range | undefined;
  readonly locale: Locale;
  readonly onChange: (range: Range | undefined) => void;
}) {
  const [draft, setDraft] = useState(() => rangeText(range));
  const saved = `${range?.min}:${range?.max}`;
  const [seen, setSeen] = useState(saved);
  // A range changed from outside (undo, another card) replaces the draft.
  if (seen !== saved) {
    setSeen(saved);
    if (
      boxValue(draft.min) !== range?.min ||
      boxValue(draft.max) !== range?.max
    )
      setDraft(rangeText(range));
  }
  const usable = (next: typeof draft): Range | null => {
    const min = boxValue(next.min),
      max = boxValue(next.max);
    return min !== undefined && max !== undefined && min < max
      ? { min, max }
      : null;
  };
  const reversed = draft.min !== "" && draft.max !== "" && !usable(draft);
  const edit = (next: typeof draft) => {
    setDraft(next);
    if (next.min === "" && next.max === "") return onChange(undefined);
    const typed = usable(next);
    if (typed) onChange(typed);
  };
  return (
    <div
      className="grid grid-cols-2 gap-2"
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        if (range && !usable(draft)) setDraft(rangeText(range));
      }}
    >
      {(["min", "max"] as const).map((end) => {
        const label = canvasCopy(locale, end === "min" ? "minimum" : "maximum");
        return (
          <Label key={end} className="grid content-start gap-1.5">
            <span>{label}</span>
            <Input
              type="number"
              inputMode="decimal"
              aria-invalid={reversed || undefined}
              value={draft[end]}
              onChange={(event) =>
                edit({ ...draft, [end]: event.target.value })
              }
            />
          </Label>
        );
      })}
    </div>
  );
}

/**
 * Style options of a preset, generated from the options the preset declares
 * (visualization-v2 `CanvasPreset.options`): every control shown changes the
 * chart, and every option the chart draws has a control.
 */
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
  if (!preset) return null;
  const set = (patch: Partial<Preset["options"]>) => {
    const result = presetVisualizationSchema.safeParse({
      ...visual,
      options: { ...options, ...patch },
    });
    if (result.success) onChange(result.data);
  };
  const choices = (values: readonly CanvasChoice[]) =>
    values.map((value) => ({
      value,
      label: canvasChoiceLabel(value, locale),
    }));
  const keys = presetOptionKeys(preset).filter(
    (key) => !UNLISTED_OPTIONS.has(key),
  );
  if (!keys.length) return null;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {keys.map((key) => {
        if (isEnumOption(key)) {
          const allowed = (presetOptionValues(preset, key) ??
            ENUM_OPTION_VALUES[key]) as readonly CanvasChoice[];
          const fallback = allowed[0]!;
          return (
            <Picker
              key={key}
              label={canvasCopy(locale, key)}
              value={(options[key] as string | undefined) ?? fallback}
              choices={choices(allowed)}
              onChange={(value) => {
                if ((allowed as readonly string[]).includes(value))
                  set({ [key]: value === fallback ? undefined : value });
              }}
            />
          );
        }
        switch (key) {
          case "zeroBaseline":
            return (
              <Picker
                key={key}
                label={canvasCopy(locale, "zeroBaseline")}
                value={options.zeroBaseline ? "zeroOn" : "auto"}
                choices={choices(["auto", "zeroOn"])}
                onChange={(value) =>
                  set({ zeroBaseline: value === "zeroOn" ? true : undefined })
                }
              />
            );
          case "displayLimit":
            return (
              <NumberOption
                key={key}
                label={canvasCopy(locale, "displayLimit")}
                value={options.displayLimit}
                min={1}
                max={1000}
                placeholder={canvasCopy(locale, "unlimited")}
                onChange={(displayLimit) =>
                  set({
                    displayLimit:
                      displayLimit === undefined
                        ? undefined
                        : Math.min(1000, Math.max(1, Math.round(displayLimit))),
                  })
                }
              />
            );
          case "waffleCells":
            return (
              <NumberOption
                key={key}
                label={canvasCopy(locale, "waffleCells")}
                value={options.waffleCells}
                min={10}
                max={100}
                placeholder="100"
                onChange={(waffleCells) =>
                  set({
                    waffleCells:
                      waffleCells === undefined
                        ? undefined
                        : Math.min(100, Math.max(10, Math.round(waffleCells))),
                  })
                }
              />
            );
          case "target": {
            // A mapped target field is what the chart draws.
            const mapped = Boolean(visual.bindings.target?.length);
            return (
              <NumberOption
                key={key}
                label={canvasCopy(locale, "target")}
                value={mapped ? undefined : options.target}
                disabled={mapped}
                hint={
                  mapped
                    ? `${canvasCopy(locale, "mapping")} · ${canvasRoleLabel("target", locale)}`
                    : undefined
                }
                onChange={(target) => set({ target })}
              />
            );
          }
          case "range":
            return (
              <RangeOption
                key={key}
                range={options.range}
                locale={locale}
                onChange={(range) => set({ range })}
              />
            );
          case "threshold": {
            const bands = options.threshold ?? [];
            const update = (next: typeof bands) =>
              set({ threshold: next.length ? next : undefined });
            return (
              <div key={key} className="grid gap-2 sm:col-span-2">
                <span className="text-sm">
                  {canvasCopy(locale, "threshold")}
                </span>
                {bands.map((band, index) => (
                  <div
                    key={index}
                    className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-end gap-2"
                  >
                    <NumberOption
                      label={canvasCopy(locale, "thresholdValue")}
                      value={band.value}
                      onChange={(value) =>
                        value !== undefined &&
                        update(
                          bands.map((item, at) =>
                            at === index ? { ...item, value } : item,
                          ),
                        )
                      }
                    />
                    <Picker
                      label={canvasCopy(locale, "thresholdColor")}
                      value={
                        band.color.kind === "semanticRole"
                          ? band.color.role
                          : "threshold-good"
                      }
                      choices={THRESHOLD_ROLES.map((role) => ({
                        value: role,
                        label: canvasChoiceLabel(
                          THRESHOLD_CHOICES[role],
                          locale,
                        ),
                      }))}
                      onChange={(role) => {
                        const selected = THRESHOLD_ROLES.find(
                          (item) => item === role,
                        );
                        if (selected)
                          update(
                            bands.map((item, at) =>
                              at === index
                                ? {
                                    ...item,
                                    color: {
                                      kind: "semanticRole",
                                      role: selected,
                                    },
                                  }
                                : item,
                            ),
                          );
                      }}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={canvasCopy(locale, "thresholdRemove")}
                      onClick={() =>
                        update(bands.filter((_, at) => at !== index))
                      }
                    >
                      <RiCloseLine />
                    </Button>
                  </div>
                ))}
                {bands.length < 8 ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="justify-self-start"
                    onClick={() =>
                      update([
                        ...bands,
                        {
                          value: options.target ?? options.range?.max ?? 0,
                          color: {
                            kind: "semanticRole",
                            role: "threshold-warn",
                          },
                        },
                      ])
                    }
                  >
                    <RiAddLine data-icon="inline-start" />
                    {canvasCopy(locale, "thresholdAdd")}
                  </Button>
                ) : null}
              </div>
            );
          }
          default:
            return null;
        }
      })}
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
  advanced = (children) => children,
  onChange,
}: {
  readonly visual: Spec;
  readonly locale: Locale;
  readonly fields: readonly Field[];
  readonly datasetLabel?: (datasetId: string) => string;
  /** Wraps the chart-wide settings (facets, selection, scales). */
  readonly advanced?: (children: ReactNode) => ReactNode;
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
      {advanced(
        <div className="grid gap-3">
          <div className="grid gap-2 sm:grid-cols-2">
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
                if (
                  value === "none" ||
                  value === "category" ||
                  value === "range"
                )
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
          <div className="grid gap-2 sm:grid-cols-3">
            {(["x", "left", "right"] as const).map((axis) => (
              <Picker
                key={axis}
                label={`${copy("scale")} · ${named("axes", [axis])[0]!.label}`}
                value={
                  visual.scales.find((scale) => scale.axis === axis)?.type ??
                  "none"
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
        </div>,
      )}
    </div>
  );
}

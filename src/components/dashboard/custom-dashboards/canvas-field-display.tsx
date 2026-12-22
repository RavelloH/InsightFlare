import type { ColumnRef } from "@/lib/analytics/dataset";
import {
  CANVAS_VALUE_DISPLAYS,
  type ColorReference,
  getCanvasPreset,
  presetVisualizationSchema,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { canvasCopy } from "./canvas-editor-copy";
import {
  type BindableField,
  NUMERIC_TYPES,
  type PresetVisual,
} from "./canvas-editor-model";
import { AdvancedOptions, Choice, TextField } from "./canvas-form-parts";
import { canvasAutoValueDisplay } from "./category-labels";

type Style = PresetVisual["overrides"][number]["style"];
type Format = NonNullable<Style["format"]>;
const FORMATS: readonly Format[] = [
  "auto",
  "compact",
  "full",
  "percent",
  "duration",
  "decimal",
  "integer",
];
const DECIMALS = ["auto", "0", "1", "2", "3", "4", "6"] as const;
const LINE_STYLES = ["solid", "dash", "dot"] as const;
const POLARITIES = ["auto", "positive-up", "negative-up", "neutral"] as const;
const PRIMARY_TOKENS = [
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
] as const;
const SECONDARY_TOKENS = [
  "chart-secondary-1",
  "chart-secondary-2",
  "chart-secondary-3",
  "chart-secondary-4",
  "chart-secondary-5",
] as const;
const COLOR_ROLES = ["positive", "negative", "neutral"] as const;

/** A colour reference as one select value, and back. */
function colorKey(color: ColorReference | undefined): string {
  if (!color || color.kind === "auto") return "auto";
  if (color.kind === "seriesSlot") return "slot:" + color.slot;
  if (color.kind === "semanticRole") return "role:" + color.role;
  return "token:" + color.token;
}
function colorFromKey(
  key: string,
  current: ColorReference | undefined,
): ColorReference | undefined {
  if (key === "auto") return undefined;
  if (key === colorKey(current)) return current;
  const [kind, value = ""] = key.split(":");
  if (kind === "slot") return { kind: "seriesSlot", slot: Number(value) };
  if (kind === "role")
    return COLOR_ROLES.find((role) => role === value)
      ? { kind: "semanticRole", role: value as (typeof COLOR_ROLES)[number] }
      : undefined;
  const token = [...PRIMARY_TOKENS, ...SECONDARY_TOKENS].find(
    (item) => item === value,
  );
  return token ? { kind: "approvedThemeToken", token } : undefined;
}

const sameRef = (a: ColumnRef, b: ColumnRef) =>
  a.datasetId === b.datasetId && a.fieldId === b.fieldId;

/**
 * How each field in the chart is named and written: its name on legends and
 * axes, number format, decimals and unit, and how a text field's values read. Stored as the chart's per-field
 * overrides, so it works for every chart.
 */
export function FieldDisplay({
  visual,
  fields,
  datasetLabel,
  locale,
  onChange,
}: {
  readonly visual: PresetVisual;
  readonly fields: readonly BindableField[];
  readonly datasetLabel: (datasetId: string) => string;
  readonly locale: Locale;
  readonly onChange: (visual: PresetVisual) => void;
}) {
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const messages: AppMessages = getRuntimeMessages(locale);
  const formats = messages.customDashboards.canvas.formats;
  const valueDisplays = messages.customDashboards.canvas.valueDisplays;
  const axes = messages.customDashboards.canvas.spec.axes;
  // Only the styles this chart draws are offered.
  const drawn = getCanvasPreset(visual.presetId)?.fieldStyles ?? [];
  const colorOptions = (current: ColorReference | undefined) => {
    const options = [
      { id: "auto", label: formats.auto },
      ...Array.from({ length: 10 }, (_, slot) => ({
        id: "slot:" + slot,
        label: formatI18nTemplate(copy("colorSlot"), { index: slot + 1 }),
      })),
      ...PRIMARY_TOKENS.map((token, index) => ({
        id: "token:" + token,
        label: formatI18nTemplate(copy("colorPrimaryToken"), {
          index: index + 1,
        }),
      })),
      ...SECONDARY_TOKENS.map((token, index) => ({
        id: "token:" + token,
        label: formatI18nTemplate(copy("colorSecondaryToken"), {
          index: index + 1,
        }),
      })),
      { id: "role:positive", label: copy("colorPositive") },
      { id: "role:negative", label: copy("colorNegative") },
      { id: "role:neutral", label: copy("colorNeutral") },
    ];
    const key = colorKey(current);
    return options.some((option) => option.id === key)
      ? options
      : [...options, { id: key, label: key.split(":")[1] ?? key }];
  };
  const bound = Object.values(visual.bindings)
    .flat()
    .filter(
      (ref, index, all) =>
        all.findIndex((other) => sameRef(other, ref)) === index,
    );
  if (!bound.length) return null;
  const manyDatasets =
    new Set(bound.map(({ datasetId }) => datasetId)).size > 1;

  const setStyle = (ref: ColumnRef, patch: Partial<Style>) => {
    const current = visual.overrides.find((item) => sameRef(item.ref, ref));
    const style = Object.fromEntries(
      Object.entries({ ...current?.style, ...patch }).filter(
        ([, entry]) => entry !== undefined && entry !== "",
      ),
    );
    const rest = visual.overrides.filter((item) => !sameRef(item.ref, ref));
    const entry = { ref, style };
    const overrides = !Object.keys(style).length
      ? rest
      : current
        ? visual.overrides.map((item) =>
            sameRef(item.ref, ref) ? entry : item,
          )
        : [...rest, entry];
    const parsed = presetVisualizationSchema.safeParse({
      ...visual,
      overrides,
    });
    if (parsed.success) onChange(parsed.data);
  };

  // Name and unit for every field; the rest only for numbers, folded.
  const rows = (part: "basic" | "advanced") =>
    bound.map((ref) => {
      const field = fields.find(
        (item) =>
          item.datasetId === ref.datasetId && item.column.id === ref.fieldId,
      );
      const style =
        visual.overrides.find((item) => sameRef(item.ref, ref))?.style ?? {};
      const numeric = field ? NUMERIC_TYPES.has(field.column.type) : false;
      const name = field?.column.label ?? ref.fieldId;
      const heading = manyDatasets
        ? `${datasetLabel(ref.datasetId)} · ${name}`
        : name;
      if (part === "advanced" && !numeric) return null;
      return (
        <fieldset
          key={`${ref.datasetId}\u0000${ref.fieldId}`}
          className="grid min-w-0 gap-2"
        >
          <legend className="mb-1.5 text-xs font-medium">{heading}</legend>
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            {part === "basic" ? (
              <>
                <TextField
                  label={`${copy("displayName")} · ${heading}`}
                  shownLabel={copy("displayName")}
                  value={style.label ?? ""}
                  placeholder={name}
                  maxLength={120}
                  onChange={(label) => setStyle(ref, { label })}
                />
                {drawn.includes("subtract") &&
                visual.bindings.delta?.some((item) => sameRef(item, ref)) ? (
                  <Choice
                    label={`${copy("fieldDirection")} · ${heading}`}
                    shownLabel={copy("fieldDirection")}
                    value={style.subtract ? "subtract" : "add"}
                    options={[
                      { id: "add", label: copy("directionAdd") },
                      { id: "subtract", label: copy("directionSubtract") },
                    ]}
                    onChange={(direction) =>
                      setStyle(ref, {
                        subtract: direction === "subtract" ? true : undefined,
                      })
                    }
                  />
                ) : null}
                {field?.column.type === "string" ? (
                  <Choice
                    label={`${copy("valueDisplay")} · ${heading}`}
                    shownLabel={copy("valueDisplay")}
                    value={style.valueDisplay ?? "auto"}
                    options={[
                      {
                        id: "auto",
                        label: formatI18nTemplate(copy("valueDisplayAuto"), {
                          kind: valueDisplays[
                            canvasAutoValueDisplay(field.column)
                          ],
                        }),
                      },
                      ...CANVAS_VALUE_DISPLAYS.map((id) => ({
                        id,
                        label: valueDisplays[id],
                      })),
                    ]}
                    onChange={(display) =>
                      setStyle(ref, {
                        valueDisplay: CANVAS_VALUE_DISPLAYS.find(
                          (id) => id === display,
                        ),
                      })
                    }
                  />
                ) : (
                  <TextField
                    label={`${copy("displayUnit")} · ${heading}`}
                    shownLabel={copy("displayUnit")}
                    value={style.displayUnit ?? ""}
                    maxLength={32}
                    onChange={(displayUnit) => setStyle(ref, { displayUnit })}
                  />
                )}
              </>
            ) : (
              <>
                {numeric ? (
                  <>
                    <Choice
                      label={`${copy("displayFormat")} · ${heading}`}
                      shownLabel={copy("displayFormat")}
                      value={style.format ?? "auto"}
                      options={FORMATS.map((id) => ({
                        id,
                        label: formats[id],
                      }))}
                      onChange={(format) => {
                        const next = FORMATS.find((item) => item === format);
                        if (next)
                          setStyle(ref, {
                            format: next === "auto" ? undefined : next,
                          });
                      }}
                    />
                    <Choice
                      label={`${copy("displayDecimals")} · ${heading}`}
                      shownLabel={copy("displayDecimals")}
                      value={
                        style.decimals === undefined
                          ? "auto"
                          : String(style.decimals)
                      }
                      options={DECIMALS.map((id) => ({
                        id,
                        label: id === "auto" ? formats.auto : id,
                      }))}
                      onChange={(decimals) =>
                        setStyle(ref, {
                          decimals:
                            decimals === "auto" ? undefined : Number(decimals),
                        })
                      }
                    />
                    <Choice
                      label={`${copy("fieldPolarity")} · ${heading}`}
                      shownLabel={copy("fieldPolarity")}
                      value={style.polarity ?? "auto"}
                      options={POLARITIES.map((id) => ({
                        id,
                        label:
                          id === "auto"
                            ? formats.auto
                            : copy(
                                id === "positive-up"
                                  ? "polarityPositiveUp"
                                  : id === "negative-up"
                                    ? "polarityNegativeUp"
                                    : "polarityNeutral",
                              ),
                      }))}
                      onChange={(polarity) => {
                        const next = POLARITIES.find(
                          (item) => item === polarity,
                        );
                        if (next)
                          setStyle(ref, {
                            polarity: next === "auto" ? undefined : next,
                          });
                      }}
                    />
                  </>
                ) : null}
                {numeric && drawn.includes("axis") ? (
                  <Choice
                    label={`${copy("fieldAxis")} · ${heading}`}
                    shownLabel={copy("fieldAxis")}
                    value={style.axis ?? "left"}
                    options={(["left", "right"] as const).map((id) => ({
                      id,
                      label: axes[id],
                    }))}
                    onChange={(axis) =>
                      setStyle(ref, {
                        axis: axis === "right" ? "right" : undefined,
                      })
                    }
                  />
                ) : null}
                {numeric && drawn.includes("lineStyle") ? (
                  <Choice
                    label={`${copy("fieldLineStyle")} · ${heading}`}
                    shownLabel={copy("fieldLineStyle")}
                    value={style.lineStyle ?? "solid"}
                    options={LINE_STYLES.map((id) => ({
                      id,
                      label: copy(
                        id === "solid"
                          ? "lineSolid"
                          : id === "dash"
                            ? "lineDash"
                            : "lineDot",
                      ),
                    }))}
                    onChange={(lineStyle) => {
                      const next = LINE_STYLES.find(
                        (item) => item === lineStyle,
                      );
                      setStyle(ref, {
                        lineStyle: next === "solid" ? undefined : next,
                      });
                    }}
                  />
                ) : null}
                {numeric && drawn.includes("color") ? (
                  <Choice
                    label={`${copy("fieldColor")} · ${heading}`}
                    shownLabel={copy("fieldColor")}
                    value={colorKey(style.color)}
                    options={colorOptions(style.color)}
                    onChange={(key) =>
                      setStyle(ref, { color: colorFromKey(key, style.color) })
                    }
                  />
                ) : null}
              </>
            )}
          </div>
        </fieldset>
      );
    });
  const hasAdvanced = bound.some((ref) => {
    const field = fields.find(
      (item) =>
        item.datasetId === ref.datasetId && item.column.id === ref.fieldId,
    );
    return field ? NUMERIC_TYPES.has(field.column.type) : false;
  });
  // Open from the start when the card already sets any of them.
  const advancedSet = visual.overrides.some(({ style }) =>
    (
      ["format", "decimals", "polarity", "axis", "lineStyle", "color"] as const
    ).some((key) => style[key] !== undefined),
  );
  return (
    <div className="grid min-w-0 gap-4">
      {rows("basic")}
      {hasAdvanced ? (
        <AdvancedOptions
          label={copy("advancedOptions")}
          defaultOpen={advancedSet}
        >
          {rows("advanced")}
        </AdvancedOptions>
      ) : null}
    </div>
  );
}

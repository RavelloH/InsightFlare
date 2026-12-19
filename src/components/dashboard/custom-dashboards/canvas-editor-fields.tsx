import { useId } from "react";
import { Button } from "@insightflare/ui/button";
import { Label } from "@insightflare/ui/label";
import { RadioGroup, RadioGroupItem } from "@insightflare/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import {
  RiAlertLine,
  RiErrorWarningLine,
  RiInformationLine,
} from "@remixicon/react";

import type { ColumnRef } from "@/lib/analytics/dataset";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  canvasRoleAccepts,
  getCanvasPreset,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";
import { formatI18nTemplate } from "@/lib/i18n/template";

import type { canvasCopy } from "./canvas-editor-copy";
import { canvasFieldLabel, canvasRoleLabel } from "./canvas-editor-copy";
import { type Hint, type HintAction } from "./canvas-editor-diagnostics";
import {
  type BindableField,
  missingRoles,
  type PresetVisual,
} from "./canvas-editor-model";
import { Reveal } from "./canvas-editor-motion";
import { FormSection } from "./card-editor-frame";

export type Copy = (key: Parameters<typeof canvasCopy>[1]) => string;
const encode = (ref: ColumnRef) => `${ref.datasetId}\u0000${ref.fieldId}`;

/**
 * Which field fills each place of the chart. Fields are filled in on their
 * own as data arrives; each place can be changed or cleared here.
 */
export function FieldMapping({
  visual,
  fields,
  loaded,
  datasetLabel,
  locale,
  copy,
  onChange,
  onExample,
}: {
  readonly visual: PresetVisual;
  readonly fields: readonly BindableField[];
  /** False until a read of the current data has finished. */
  readonly loaded: boolean;
  readonly datasetLabel: (datasetId: string) => string;
  readonly locale: Locale;
  readonly copy: Copy;
  readonly onChange: (visual: PresetVisual) => void;
  /** Replaces the data with the chart's example, when it has one. */
  readonly onExample?: () => void;
}) {
  const preset = getCanvasPreset(visual.presetId);
  if (!preset) return null;
  const roles = Object.entries(preset.roles);
  if (!roles.length) return null;
  const manyDatasets = new Set(fields.map((field) => field.datasetId)).size > 1;
  const fieldLabel = (datasetId: string, text: string) =>
    manyDatasets ? `${datasetLabel(datasetId)} · ${text}` : text;
  const missing = loaded ? missingRoles(preset, fields) : [];
  return (
    <FormSection title={copy("mapping")} section="mapping">
      <Reveal
        id={
          missing.length
            ? "missing"
            : !loaded && !fields.length
              ? "waiting"
              : "ready"
        }
        empty={!missing.length && (loaded || fields.length > 0)}
        pull="-mt-4"
      >
        {!loaded && !fields.length ? (
          <p className="text-xs text-muted-foreground">{copy("dataFirst")}</p>
        ) : null}
        {missing.length ? (
          <div className="grid gap-2 border border-border bg-muted/30 p-3 text-xs">
            <p>
              {formatI18nTemplate(copy("missingRoles"), {
                roles: missing
                  .map((role) => canvasRoleLabel(role, locale))
                  .join(copy("listSeparator")),
              })}
            </p>
            {onExample ? (
              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onExample}
                >
                  {copy("useExample")}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </Reveal>
      <Reveal id={visual.presetId}>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          {roles.map(([role, rule]) => {
            const selected = visual.bindings[role] ?? [];
            const roleLabel = canvasRoleLabel(role, locale);
            const eligible = fields
              .filter(({ column }) => canvasRoleAccepts(rule.kind, column))
              .map(({ datasetId, column }) => ({
                id: encode({ datasetId, fieldId: column.id }),
                ref: { datasetId, fieldId: column.id },
                label: fieldLabel(datasetId, canvasFieldLabel(column, locale)),
              }));
            const labelOf = (ref: ColumnRef) =>
              eligible.find((item) => item.id === encode(ref))?.label ??
              fieldLabel(
                ref.datasetId,
                canvasFieldLabel(
                  fields.find(
                    (field) =>
                      field.datasetId === ref.datasetId &&
                      field.column.id === ref.fieldId,
                  )?.column ?? { id: ref.fieldId, label: ref.fieldId },
                  locale,
                ),
              );
            const put = (next: ColumnRef[]) =>
              onChange({
                ...visual,
                bindings: { ...visual.bindings, [role]: next },
              });
            const slots = Math.max(
              selected.length + (selected.length < rule.max ? 1 : 0),
              rule.min,
              1,
            );
            return (
              <fieldset
                key={role}
                className={
                  rule.max > 1
                    ? "grid min-w-0 gap-2 sm:col-span-2"
                    : "grid min-w-0 gap-2"
                }
              >
                <legend className="mb-1.5 text-sm">
                  {roleLabel}
                  {rule.min ? (
                    selected.length < rule.min ? (
                      <span className="text-xs text-destructive">
                        {` · ${copy("required")}`}
                      </span>
                    ) : null
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {` · ${copy("optional")}`}
                    </span>
                  )}
                </legend>
                <div
                  className={
                    rule.max > 1
                      ? "grid min-w-0 gap-2 sm:grid-cols-2"
                      : "grid min-w-0"
                  }
                >
                  {Array.from({ length: slots }, (_, index) => {
                    const current = selected[index];
                    const others = selected.filter((_, i) => i !== index);
                    const options = eligible.filter(
                      (item) => !others.some((ref) => encode(ref) === item.id),
                    );
                    const shown =
                      current &&
                      !options.some((item) => item.id === encode(current))
                        ? [
                            {
                              id: encode(current),
                              ref: current,
                              label: labelOf(current),
                            },
                            ...options,
                          ]
                        : options;
                    const label =
                      rule.max > 1 ? `${roleLabel} ${index + 1}` : roleLabel;
                    return (
                      <Select
                        key={index}
                        value={current ? encode(current) : "none"}
                        onValueChange={(value) => {
                          const next = [...selected];
                          if (value === "none") next.splice(index, 1);
                          else {
                            const ref = shown.find((item) => item.id === value);
                            if (!ref) return;
                            next[index] = ref.ref;
                          }
                          put(next);
                        }}
                      >
                        <SelectTrigger aria-label={label} className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">
                            {current
                              ? copy("clearField")
                              : index >= Math.max(rule.min, 1)
                                ? formatI18nTemplate(copy("addRole"), {
                                    role: roleLabel,
                                  })
                                : rule.min
                                  ? copy("chooseField")
                                  : copy("none")}
                          </SelectItem>
                          {shown.map((item) => (
                            <SelectItem key={item.id} value={item.id}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    );
                  })}
                </div>
              </fieldset>
            );
          })}
        </div>
      </Reveal>
    </FormSection>
  );
}

const hintIcons = {
  error: RiErrorWarningLine,
  warning: RiAlertLine,
  info: RiInformationLine,
} as const;
const hintTone = {
  error: "border-destructive",
  warning: "border-warning-border",
  info: "border-border",
} as const;

/**
 * What stands between the form and a good chart, in words: failures, charts
 * the data does not suit, and data that is empty or approximate. Each can
 * offer the one change that fixes it.
 */
export function PreviewHints({
  hints,
  label,
  onAction,
}: {
  readonly hints: readonly Hint[];
  readonly label: string;
  readonly onAction: (action: HintAction) => void;
}) {
  return (
    <Reveal
      id={hints.map(({ id }) => id).join("|") || "none"}
      empty={!hints.length}
      pull="-mt-2"
    >
      {hints.length ? (
        <ul aria-label={label} className="grid gap-2">
          {hints.map((hint) => {
            const Icon = hintIcons[hint.tone];
            return (
              <li
                key={hint.id}
                role={hint.tone === "error" ? "alert" : undefined}
                className={`flex min-w-0 gap-2 border-l-2 px-2 py-1 text-xs ${hintTone[hint.tone]}`}
              >
                <Icon
                  aria-hidden
                  className={`mt-0.5 size-3.5 shrink-0 ${hint.tone === "error" ? "text-destructive" : "text-muted-foreground"}`}
                />
                <div className="grid min-w-0 gap-1">
                  <p className="font-medium break-words">{hint.title}</p>
                  {hint.detail ? (
                    <p className="break-words text-muted-foreground">
                      {hint.detail}
                    </p>
                  ) : null}
                  {hint.action ? (
                    <div>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => hint.action && onAction(hint.action)}
                      >
                        {hint.action.label}
                      </Button>
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </Reveal>
  );
}

export function SizeChoice({
  sizes,
  value,
  labels,
  label,
  onChange,
}: {
  readonly sizes: readonly CardSize[];
  readonly value: CardSize;
  readonly labels: Readonly<Record<CardSize, string>>;
  readonly label: string;
  readonly onChange: (size: CardSize) => void;
}) {
  const id = useId();
  return (
    <div className="grid min-w-0 gap-2">
      <span id={id} className="text-sm">
        {label}
      </span>
      <RadioGroup
        aria-labelledby={id}
        value={value}
        onValueChange={(next) => {
          const size = sizes.find((item) => item === next);
          if (size) onChange(size);
        }}
        className="flex flex-wrap gap-x-5 gap-y-2"
      >
        {sizes.map((size) => (
          <Label key={size} className="flex items-center gap-2 font-normal">
            <RadioGroupItem value={size} />
            {labels[size]}
          </Label>
        ))}
      </RadioGroup>
    </div>
  );
}

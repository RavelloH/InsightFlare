import { type ReactNode } from "react";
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

import { type CanvasTransform } from "@/lib/analytics/canvas-transforms-schema";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { Growing, Row } from "./canvas-editor-motion";

export type TransformMessages =
  AppMessages["customDashboards"]["canvas"]["transforms"];
export type TransformCopyKey = Exclude<
  keyof TransformMessages,
  "options" | "about"
>;
export type Options = TransformMessages["options"];
export type Copy = (key: TransformCopyKey) => string;
export type Option = { readonly value: string; readonly label: string };

export const KINDS = [
  "formula",
  "filter",
  "sort",
  "group",
  "gapFill",
  "window",
  "normalize",
  "cast",
  "pivot",
  "unpivot",
  "seriesSplit",
  "project",
  "align",
  "union",
] as const;
export type Kind = (typeof KINDS)[number];
export type Step = CanvasTransform;
export type Of<K extends Kind> = Extract<Step, { kind: K }>;
export type Order = Of<"sort">["params"]["order"][number];
export type Predicate = Of<"filter">["params"]["predicates"][number];
export type Measure = Of<"group">["params"]["measures"][number];
export type FormulaOutput = Of<"formula">["params"]["outputs"][number];
export type ProjectField = Of<"project">["params"]["fields"][number];

export const isLegacyFormula = (t: Step) =>
  t.kind === "formula" && t.params.dialect === "legacy-af";

export const asc = (): Order => ({
  fieldId: "",
  direction: "asc",
  absent: "last",
});
export const predicate = (): Predicate => ({
  fieldId: "",
  operator: "eq",
  value: "",
});
export const measure = (index: number): Measure => ({
  operator: "sum",
  fieldId: "",
  as: index ? `total_${index + 1}` : "total",
});
export const output = (index: number): FormulaOutput => ({
  fieldId: `result_${index + 1}`,
  expression: "",
  variables: [],
});

export function initial(
  kind: Kind,
  id: string,
  inputs: readonly string[],
): Step {
  const first = inputs[0] ? [inputs[0]] : [];
  switch (kind) {
    case "formula":
      return {
        id,
        kind,
        inputs: first,
        params: { dialect: "expr-v1", outputs: [output(0)] },
      };
    case "sort":
      return { id, kind, inputs: first, params: { order: [asc()] } };
    case "filter":
      return {
        id,
        kind,
        inputs: first,
        params: { mode: "all", predicates: [predicate()] },
      };
    case "group":
      return {
        id,
        kind,
        inputs: first,
        params: { keys: [], measures: [measure(0)] },
      };
    case "gapFill":
      return {
        id,
        kind,
        inputs: first,
        params: { timeField: "", missing: "empty" },
      };
    case "window":
      return {
        id,
        kind,
        inputs: first,
        params: {
          operation: "rollingAvg",
          fieldId: "",
          as: "window_value",
          partitionBy: [],
          order: [asc()],
          frame: 3,
          warmup: "null",
          gap: "availableOnly",
          ties: "competition",
        },
      };
    case "normalize":
      return {
        id,
        kind,
        inputs: first,
        params: {
          method: "percentOfTotal",
          fieldId: "",
          as: "share",
          partitionBy: [],
        },
      };
    case "cast":
      return {
        id,
        kind,
        inputs: first,
        params: { fieldId: "", as: "converted", mode: "integer-to-text" },
      };
    case "pivot":
      return {
        id,
        kind,
        inputs: first,
        params: { rowFields: [], columnField: "", measures: [""] },
      };
    case "unpivot":
      return {
        id,
        kind,
        inputs: first,
        params: {
          keyFields: [],
          fields: [""],
          nameField: "name",
          valueField: "value",
        },
      };
    case "seriesSplit":
      return {
        id,
        kind,
        inputs: first,
        params: {
          seriesField: "",
          periodKeys: [],
          weightField: "",
          limit: 5,
          other: "off",
        },
      };
    case "project":
      return {
        id,
        kind,
        inputs: first,
        params: { fields: [{ fieldId: "" }] },
      };
    case "union":
      return {
        id,
        kind,
        inputs: inputs.slice(0, 2),
        params: { mode: "append" },
      };
    case "align":
      return {
        id,
        kind,
        inputs: inputs.slice(0, 2),
        params: {
          mode: "left",
          keys: [{ left: "", right: "" }],
          matchAbsent: "never",
          broadcast: "none",
        },
      };
  }
}

export const patch = <T,>(list: readonly T[], index: number, value: T) =>
  list.map((item, i) => (index === i ? value : item));

export function Pick({
  label,
  value,
  options,
  placeholder,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: readonly Option[];
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
}) {
  // A value the list no longer offers stays visible rather than blank.
  const shown =
    !value || options.some((option) => option.value === value)
      ? options
      : [{ value, label: value }, ...options];
  return (
    <Label className="grid min-w-0 content-start gap-1.5">
      <span>{label}</span>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger
          aria-label={label}
          className="w-full"
          disabled={disabled}
        >
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {shown.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Label>
  );
}

export function Text({
  label,
  value,
  placeholder,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Label className="grid min-w-0 content-start gap-1.5">
      <span>{label}</span>
      <Input
        aria-label={label}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </Label>
  );
}

export function NumberField({
  label,
  value,
  min,
  max,
  onChange,
}: {
  readonly label: string;
  readonly value: number | undefined;
  readonly min: number;
  readonly max: number;
  readonly onChange: (value: number) => void;
}) {
  return (
    <Label className="grid min-w-0 content-start gap-1.5">
      <span>{label}</span>
      <Input
        type="number"
        aria-label={label}
        min={min}
        max={max}
        value={value !== undefined && Number.isFinite(value) ? value : ""}
        onChange={(event) => onChange(event.target.valueAsNumber)}
      />
    </Label>
  );
}

/** A repeated group of fields with its own add and remove buttons. */
export function List<T>({
  label,
  itemLabel,
  items,
  min,
  max,
  onChange,
  make,
  render,
  copy,
  columns = "sm:grid-cols-2",
}: {
  readonly label: string;
  readonly itemLabel: string;
  readonly items: readonly T[];
  readonly min: number;
  readonly max: number;
  readonly onChange: (items: T[]) => void;
  readonly make: (index: number) => T;
  readonly render: (
    item: T,
    index: number,
    edit: (item: T) => void,
  ) => ReactNode;
  readonly copy: Copy;
  readonly columns?: string;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="mb-2 text-xs font-medium">{label}</legend>
      <Growing className="grid gap-2" empty={!items.length} pull="-mt-2">
        {items.map((item, index) => (
          <Row
            key={index}
            id={index}
            className="flex min-w-0 items-end gap-2 border-l border-border pl-3"
          >
            <div className={`grid min-w-0 flex-1 gap-2 ${columns}`}>
              {render(item, index, (next) =>
                onChange(patch(items, index, next)),
              )}
            </div>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              disabled={items.length <= min}
              aria-label={`${copy("remove")} · ${itemLabel} ${index + 1}`}
              onClick={() => onChange(items.filter((_, i) => i !== index))}
            >
              <RiCloseLine />
            </Button>
          </Row>
        ))}
      </Growing>
      {items.length < max ? (
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onChange([...items, make(items.length)])}
          >
            <RiAddLine data-icon="inline-start" />
            {formatI18nTemplate(copy("addItem"), { item: itemLabel })}
          </Button>
        </div>
      ) : null}
    </fieldset>
  );
}

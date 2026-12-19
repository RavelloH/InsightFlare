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
import {
  RiAddLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiEditLine,
} from "@remixicon/react";

import { CANVAS_FORMULA_LIMITS } from "@/lib/analytics/canvas-formula";
import {
  type CanvasTransform,
  canvasTransformSchema,
} from "@/lib/analytics/canvas-transforms-schema";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { EditorIssueList, schemaIssues } from "./canvas-editor-issues";
import type { BindableField } from "./canvas-editor-model";
import { Growing, Reveal, Row } from "./canvas-editor-motion";
import { CanvasLegacyFormulaControl } from "./canvas-legacy-formula-control";
import type { SourceCatalog } from "./source-catalog";

type TransformMessages =
  AppMessages["customDashboards"]["canvas"]["transforms"];
type TransformCopyKey = Exclude<keyof TransformMessages, "options" | "about">;
type Options = TransformMessages["options"];
type Copy = (key: TransformCopyKey) => string;
type Option = { readonly value: string; readonly label: string };

const KINDS = [
  "formula",
  "filter",
  "sort",
  "group",
  "window",
  "normalize",
  "pivot",
  "unpivot",
  "seriesSplit",
  "project",
  "align",
] as const;
type Kind = (typeof KINDS)[number];
type Step = CanvasTransform;
type Of<K extends Kind> = Extract<Step, { kind: K }>;
type Order = Of<"sort">["params"]["order"][number];
type Predicate = Of<"filter">["params"]["predicates"][number];
type Measure = Of<"group">["params"]["measures"][number];
type FormulaOutput = Of<"formula">["params"]["outputs"][number];
type ProjectField = Of<"project">["params"]["fields"][number];

const isLegacyFormula = (t: Step) =>
  t.kind === "formula" && t.params.dialect === "legacy-af";

const asc = (): Order => ({ fieldId: "", direction: "asc", absent: "last" });
const predicate = (): Predicate => ({ fieldId: "", operator: "eq", value: "" });
const measure = (index: number): Measure => ({
  operator: "sum",
  fieldId: "",
  as: index ? `total_${index + 1}` : "total",
});
const output = (index: number): FormulaOutput => ({
  fieldId: `result_${index + 1}`,
  expression: "",
  variables: [],
});

function initial(kind: Kind, id: string, inputs: readonly string[]): Step {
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

const patch = <T,>(list: readonly T[], index: number, value: T) =>
  list.map((item, i) => (index === i ? value : item));

function Pick({
  label,
  value,
  options,
  placeholder,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: readonly Option[];
  readonly placeholder?: string;
  readonly onChange: (value: string) => void;
}) {
  // A value the list no longer offers stays visible rather than blank.
  const shown =
    !value || options.some((option) => option.value === value)
      ? options
      : [{ value, label: value }, ...options];
  return (
    <Label className="grid min-w-0 gap-1.5">
      <span>{label}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label} className="w-full">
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

function Text({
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
    <Label className="grid min-w-0 gap-1.5">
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

function NumberField({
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
    <Label className="grid min-w-0 gap-1.5">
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
function List<T>({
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

type ParameterProps = {
  readonly draft: Step;
  readonly set: (step: Step) => void;
  readonly fields: readonly BindableField[];
  readonly copy: Copy;
  readonly options: Options;
  readonly datasetLabel: (id: string) => string;
};

function Parameters({
  draft,
  set,
  fields,
  copy,
  options,
  datasetLabel,
}: ParameterProps) {
  const fieldsOf = (datasetId: string | undefined): Option[] =>
    fields
      .filter((field) => field.datasetId === datasetId)
      .map(({ column }) => ({
        value: column.id,
        label:
          column.label && column.label !== column.id
            ? `${column.label} (${column.id})`
            : column.id,
      }));
  const known = fieldsOf(draft.inputs[0]);
  // Before the input has been read, a field is typed by its ID.
  const field = (
    label: string,
    value: string,
    change: (value: string) => void,
    choices: readonly Option[] = known,
  ) =>
    choices.length ? (
      <Pick
        label={label}
        value={value}
        options={choices}
        placeholder={copy("chooseField")}
        onChange={change}
      />
    ) : (
      <Text label={label} value={value} onChange={change} />
    );
  const choose = <G extends keyof Options>(
    group: G,
    values: readonly (keyof Options[G] & string)[],
  ): Option[] =>
    values.map((value) => ({
      value,
      label: String(options[group][value]),
    }));
  const fieldList = (
    label: string,
    itemLabel: string,
    values: readonly string[],
    change: (values: string[]) => void,
    minimum = 0,
  ) => (
    <List
      label={label}
      itemLabel={itemLabel}
      items={values}
      min={minimum}
      max={16}
      make={() => ""}
      onChange={change}
      copy={copy}
      columns=""
      render={(value, index, edit) =>
        field(`${itemLabel} ${index + 1}`, value, edit)
      }
    />
  );
  const order = (
    values: readonly Order[],
    change: (values: Order[]) => void,
    label = copy("sortBy"),
  ) => (
    <List
      label={label}
      itemLabel={copy("sortField")}
      items={values}
      min={1}
      max={8}
      make={asc}
      onChange={change}
      copy={copy}
      columns="sm:grid-cols-3"
      render={(item, index, edit) => (
        <>
          {field(`${copy("sortField")} ${index + 1}`, item.fieldId, (fieldId) =>
            edit({ ...item, fieldId }),
          )}
          <Pick
            label={copy("direction")}
            value={item.direction}
            options={choose("direction", ["asc", "desc"])}
            onChange={(direction) =>
              edit({
                ...item,
                direction: direction === "desc" ? "desc" : "asc",
              })
            }
          />
          <Pick
            label={copy("absent")}
            value={item.absent}
            options={choose("absent", ["first", "last"])}
            onChange={(absent) =>
              edit({ ...item, absent: absent === "first" ? "first" : "last" })
            }
          />
        </>
      )}
    />
  );
  switch (draft.kind) {
    case "sort":
      return order(draft.params.order, (order) =>
        set({ ...draft, params: { order } }),
      );
    case "filter":
      return (
        <>
          <Pick
            label={copy("match")}
            value={draft.params.mode}
            options={choose("mode", ["all", "any"])}
            onChange={(mode) =>
              set({
                ...draft,
                params: {
                  ...draft.params,
                  mode: mode === "any" ? "any" : "all",
                },
              })
            }
          />
          <List
            label={copy("conditions")}
            itemLabel={copy("condition")}
            items={draft.params.predicates}
            min={1}
            max={12}
            make={predicate}
            onChange={(predicates) =>
              set({ ...draft, params: { ...draft.params, predicates } })
            }
            copy={copy}
            columns="sm:grid-cols-2"
            render={(p, index, edit) => (
              <>
                {field(`${copy("field")} ${index + 1}`, p.fieldId, (fieldId) =>
                  edit({ ...p, fieldId }),
                )}
                <Pick
                  label={copy("operator")}
                  value={p.operator}
                  options={choose("operator", [
                    "eq",
                    "ne",
                    "gt",
                    "ge",
                    "lt",
                    "le",
                    "isPresent",
                    "isNull",
                    "isMissing",
                  ])}
                  onChange={(operator) => {
                    if (
                      operator === "isNull" ||
                      operator === "isMissing" ||
                      operator === "isPresent"
                    )
                      edit({ fieldId: p.fieldId, operator });
                    else if (
                      operator === "eq" ||
                      operator === "ne" ||
                      operator === "gt" ||
                      operator === "ge" ||
                      operator === "lt" ||
                      operator === "le"
                    )
                      edit({
                        fieldId: p.fieldId,
                        operator,
                        value: "value" in p ? p.value : "",
                      });
                  }}
                />
                {"value" in p ? (
                  <>
                    <Pick
                      label={copy("valueType")}
                      value={
                        typeof p.value === "number"
                          ? "number"
                          : typeof p.value === "boolean"
                            ? "boolean"
                            : "text"
                      }
                      options={choose("valueType", [
                        "text",
                        "number",
                        "boolean",
                      ])}
                      onChange={(type) =>
                        edit({
                          ...p,
                          value:
                            type === "number"
                              ? 0
                              : type === "boolean"
                                ? false
                                : "",
                        })
                      }
                    />
                    {typeof p.value === "boolean" ? (
                      <Pick
                        label={copy("value")}
                        value={p.value ? "true" : "false"}
                        options={choose("boolean", ["true", "false"])}
                        onChange={(v) => edit({ ...p, value: v === "true" })}
                      />
                    ) : typeof p.value === "number" ? (
                      <NumberField
                        label={copy("value")}
                        value={p.value}
                        min={-Number.MAX_VALUE}
                        max={Number.MAX_VALUE}
                        onChange={(value) => edit({ ...p, value })}
                      />
                    ) : (
                      <Text
                        label={copy("value")}
                        value={p.value}
                        onChange={(value) => edit({ ...p, value })}
                      />
                    )}
                  </>
                ) : null}
              </>
            )}
          />
        </>
      );
    case "group":
      return (
        <>
          {fieldList(copy("groupBy"), copy("key"), draft.params.keys, (keys) =>
            set({ ...draft, params: { ...draft.params, keys } }),
          )}
          <List
            label={copy("measures")}
            itemLabel={copy("measure")}
            items={draft.params.measures}
            min={1}
            max={12}
            make={measure}
            onChange={(measures) =>
              set({ ...draft, params: { ...draft.params, measures } })
            }
            copy={copy}
            columns="sm:grid-cols-3"
            render={(m, index, edit) => (
              <>
                <Pick
                  label={copy("aggregation")}
                  value={m.operator}
                  options={choose("aggregation", [
                    "sum",
                    "avg",
                    "min",
                    "max",
                    "countRows",
                    "countPresent",
                    "countDistinct",
                  ])}
                  onChange={(operator) => {
                    if (operator === "countRows") edit({ operator, as: m.as });
                    else if (
                      operator === "sum" ||
                      operator === "avg" ||
                      operator === "min" ||
                      operator === "max" ||
                      operator === "countPresent" ||
                      operator === "countDistinct"
                    )
                      edit({ ...m, operator, fieldId: m.fieldId ?? "" });
                  }}
                />
                {m.operator !== "countRows" ? (
                  field(
                    `${copy("field")} ${index + 1}`,
                    m.fieldId ?? "",
                    (fieldId) => edit({ ...m, fieldId }),
                  )
                ) : (
                  <span />
                )}
                <Text
                  label={copy("outputName")}
                  value={m.as}
                  onChange={(as) => edit({ ...m, as })}
                />
              </>
            )}
          />
        </>
      );
    case "window": {
      const p = draft.params;
      const change = (params: typeof p) => set({ ...draft, params });
      const rolling =
        p.operation === "rollingAvg" || p.operation === "rollingSum";
      const offsetBased = [
        "difference",
        "rateOfChange",
        "lag",
        "lead",
      ].includes(p.operation);
      return (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Pick
              label={copy("calculation")}
              value={p.operation}
              options={choose("window", [
                "rollingAvg",
                "rollingSum",
                "cumulativeSum",
                "difference",
                "rateOfChange",
                "lag",
                "lead",
                "rank",
              ])}
              onChange={(value) => {
                const operation = (
                  [
                    "rollingAvg",
                    "rollingSum",
                    "cumulativeSum",
                    "difference",
                    "rateOfChange",
                    "lag",
                    "lead",
                    "rank",
                  ] as const
                ).find((item) => item === value);
                if (!operation) return;
                const isRolling =
                  operation === "rollingAvg" || operation === "rollingSum";
                const isOffset = [
                  "difference",
                  "rateOfChange",
                  "lag",
                  "lead",
                ].includes(operation);
                change({
                  ...p,
                  operation,
                  frame: isRolling ? (p.frame ?? 3) : undefined,
                  offset: isOffset ? (p.offset ?? 1) : undefined,
                  gap: operation === "rank" ? "availableOnly" : p.gap,
                  bucketEndField:
                    operation === "rank" ? undefined : p.bucketEndField,
                });
              }}
            />
            {field(copy("field"), p.fieldId, (fieldId) =>
              change({ ...p, fieldId }),
            )}
            {rolling ? (
              <NumberField
                label={copy("windowSize")}
                value={p.frame}
                min={1}
                max={100}
                onChange={(frame) => change({ ...p, frame })}
              />
            ) : null}
            {offsetBased ? (
              <NumberField
                label={copy("offset")}
                value={p.offset}
                min={1}
                max={100}
                onChange={(offset) => change({ ...p, offset })}
              />
            ) : null}
            <Text
              label={copy("outputName")}
              value={p.as}
              onChange={(as) => change({ ...p, as })}
            />
            {rolling ? (
              <Pick
                label={copy("warmup")}
                value={p.warmup}
                options={choose("warmup", ["null", "partial"])}
                onChange={(warmup) =>
                  change({
                    ...p,
                    warmup: warmup === "partial" ? "partial" : "null",
                  })
                }
              />
            ) : null}
            {p.operation === "rank" ? (
              <Pick
                label={copy("ties")}
                value={p.ties}
                options={choose("ties", ["competition", "dense", "ordinal"])}
                onChange={(ties) => {
                  if (
                    ties === "competition" ||
                    ties === "dense" ||
                    ties === "ordinal"
                  )
                    change({ ...p, ties });
                }}
              />
            ) : (
              <Pick
                label={copy("gap")}
                value={p.gap}
                options={choose("gap", ["availableOnly", "contiguous"])}
                onChange={(gap) =>
                  change(
                    gap === "contiguous"
                      ? {
                          ...p,
                          gap,
                          bucketEndField: p.bucketEndField ?? "",
                          order: [
                            { ...(p.order[0] ?? asc()), direction: "asc" },
                          ],
                        }
                      : {
                          ...p,
                          gap: "availableOnly",
                          bucketEndField: undefined,
                        },
                  )
                }
              />
            )}
            {p.gap === "contiguous"
              ? field(
                  copy("bucketEnd"),
                  p.bucketEndField ?? "",
                  (bucketEndField) => change({ ...p, bucketEndField }),
                )
              : null}
          </div>
          {order(p.order, (order) => change({ ...p, order }))}
          {fieldList(
            copy("partitionBy"),
            copy("key"),
            p.partitionBy,
            (partitionBy) => change({ ...p, partitionBy }),
          )}
        </>
      );
    }
    case "normalize": {
      const p = draft.params;
      const change = (params: typeof p) => set({ ...draft, params });
      return (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Pick
              label={copy("method")}
              value={p.method}
              options={choose("normalize", [
                "percentOfTotal",
                "minMax",
                "indexBase100",
              ])}
              onChange={(method) => {
                if (method === "indexBase100")
                  change({ ...p, method, order: p.order ?? [asc()] });
                else if (method === "minMax")
                  change({ ...p, method, order: undefined });
                else if (method === "percentOfTotal")
                  change({ ...p, method, order: undefined, partitionBy: [] });
              }}
            />
            {field(copy("field"), p.fieldId, (fieldId) =>
              change({ ...p, fieldId }),
            )}
            <Text
              label={copy("outputName")}
              value={p.as}
              onChange={(as) => change({ ...p, as })}
            />
          </div>
          {p.method === "indexBase100" && p.order
            ? order(
                p.order,
                (order) => change({ ...p, order }),
                copy("baseline"),
              )
            : null}
          {p.method !== "percentOfTotal"
            ? fieldList(
                copy("partitionBy"),
                copy("key"),
                p.partitionBy,
                (partitionBy) => change({ ...p, partitionBy }),
              )
            : null}
        </>
      );
    }
    case "pivot":
      return (
        <>
          {field(copy("columnField"), draft.params.columnField, (columnField) =>
            set({ ...draft, params: { ...draft.params, columnField } }),
          )}
          {fieldList(
            copy("rowFields"),
            copy("key"),
            draft.params.rowFields,
            (rowFields) =>
              set({ ...draft, params: { ...draft.params, rowFields } }),
          )}
          {fieldList(
            copy("valueFields"),
            copy("field"),
            draft.params.measures,
            (measures) =>
              set({ ...draft, params: { ...draft.params, measures } }),
            1,
          )}
        </>
      );
    case "unpivot":
      return (
        <>
          {fieldList(
            copy("keyFields"),
            copy("key"),
            draft.params.keyFields,
            (keyFields) =>
              set({ ...draft, params: { ...draft.params, keyFields } }),
          )}
          {fieldList(
            copy("valueFields"),
            copy("field"),
            draft.params.fields,
            (values) =>
              set({ ...draft, params: { ...draft.params, fields: values } }),
            1,
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <Text
              label={copy("nameField")}
              value={draft.params.nameField}
              onChange={(nameField) =>
                set({ ...draft, params: { ...draft.params, nameField } })
              }
            />
            <Text
              label={copy("valueField")}
              value={draft.params.valueField}
              onChange={(valueField) =>
                set({ ...draft, params: { ...draft.params, valueField } })
              }
            />
          </div>
        </>
      );
    case "seriesSplit": {
      const p = draft.params;
      const change = (params: typeof p) => set({ ...draft, params });
      const rankingFields = fieldsOf(draft.inputs[1]);
      return (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {field(copy("seriesField"), p.seriesField, (seriesField) =>
              change({ ...p, seriesField }),
            )}
            {field(copy("weightField"), p.weightField, (weightField) =>
              change({ ...p, weightField }),
            )}
            <NumberField
              label={copy("topN")}
              value={p.limit}
              min={1}
              max={20}
              onChange={(limit) => change({ ...p, limit })}
            />
            <Pick
              label={copy("other")}
              value={p.other}
              options={choose("other", ["off", "verified"])}
              onChange={(other) =>
                change({
                  ...p,
                  other: other === "verified" ? "verified" : "off",
                })
              }
            />
            {p.ranking
              ? field(
                  copy("rankingSeries"),
                  p.ranking.seriesField,
                  (seriesField) =>
                    change({
                      ...p,
                      ranking: {
                        weightField: p.ranking?.weightField ?? "",
                        seriesField,
                      },
                    }),
                  rankingFields,
                )
              : null}
            {p.ranking
              ? field(
                  copy("rankingWeight"),
                  p.ranking.weightField,
                  (weightField) =>
                    change({
                      ...p,
                      ranking: {
                        seriesField: p.ranking?.seriesField ?? "",
                        weightField,
                      },
                    }),
                  rankingFields,
                )
              : null}
          </div>
          {fieldList(
            copy("periodKeys"),
            copy("key"),
            p.periodKeys,
            (periodKeys) => change({ ...p, periodKeys }),
          )}
        </>
      );
    }
    case "project":
      return (
        <List<ProjectField>
          label={copy("fields")}
          itemLabel={copy("field")}
          items={draft.params.fields}
          min={1}
          max={32}
          make={(): ProjectField => ({ fieldId: "" })}
          onChange={(list) => set({ ...draft, params: { fields: list } })}
          copy={copy}
          columns="sm:grid-cols-2"
          render={(item, index, edit) => (
            <>
              {field(`${copy("field")} ${index + 1}`, item.fieldId, (fieldId) =>
                edit({ ...item, fieldId }),
              )}
              <Text
                label={copy("displayName")}
                value={item.label ?? ""}
                onChange={(label) =>
                  edit(
                    label
                      ? { ...item, label }
                      : { fieldId: item.fieldId, as: item.as },
                  )
                }
              />
            </>
          )}
        />
      );
    case "align": {
      const p = draft.params;
      const change = (params: typeof p) => set({ ...draft, params });
      const right = fieldsOf(draft.inputs[1]);
      const keyed = p.broadcast === "none";
      return (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Pick
              label={copy("broadcast")}
              value={p.broadcast}
              options={choose("broadcast", ["none", "right", "left"])}
              onChange={(broadcast) => {
                if (broadcast === "none")
                  change({
                    ...p,
                    broadcast,
                    keys: p.keys.length ? p.keys : [{ left: "", right: "" }],
                  });
                else if (broadcast === "left" || broadcast === "right")
                  change({ ...p, broadcast, keys: [], mode: "inner" });
              }}
            />
            {keyed ? (
              <Pick
                label={copy("joinMode")}
                value={p.mode}
                options={choose("join", ["left", "inner", "full"])}
                onChange={(mode) => {
                  if (mode === "left" || mode === "inner" || mode === "full")
                    change({ ...p, mode });
                }}
              />
            ) : null}
            {keyed ? (
              <Pick
                label={copy("matchAbsent")}
                value={p.matchAbsent}
                options={choose("matchAbsent", ["never", "tagged"])}
                onChange={(matchAbsent) =>
                  change({
                    ...p,
                    matchAbsent: matchAbsent === "tagged" ? "tagged" : "never",
                  })
                }
              />
            ) : null}
          </div>
          {keyed ? (
            <List
              label={copy("matchKeys")}
              itemLabel={copy("key")}
              items={p.keys}
              min={1}
              max={8}
              make={() => ({ left: "", right: "" })}
              onChange={(keys) => change({ ...p, keys })}
              copy={copy}
              render={(pair, index, edit) => (
                <>
                  {field(
                    `${copy("leftField")} ${index + 1}`,
                    pair.left,
                    (left) => edit({ ...pair, left }),
                  )}
                  {field(
                    `${copy("rightField")} ${index + 1}`,
                    pair.right,
                    (value) => edit({ ...pair, right: value }),
                    right,
                  )}
                </>
              )}
            />
          ) : null}
          <List
            label={copy("rightFields")}
            itemLabel={copy("field")}
            items={p.rightFields ?? []}
            min={0}
            max={16}
            make={(index) => ({ fieldId: "", as: `right_${index + 1}` })}
            onChange={(rightFields) =>
              change({
                ...p,
                rightFields: rightFields.length ? rightFields : undefined,
              })
            }
            copy={copy}
            render={(item, index, edit) => (
              <>
                {field(
                  `${copy("field")} ${index + 1}`,
                  item.fieldId,
                  (fieldId) => edit({ ...item, fieldId }),
                  right,
                )}
                <Text
                  label={copy("outputName")}
                  value={item.as}
                  onChange={(as) => edit({ ...item, as })}
                />
              </>
            )}
          />
        </>
      );
    }
    case "formula": {
      const source = draft.inputs[0] ?? "";
      return (
        <List
          label={copy("outputs")}
          itemLabel={copy("output")}
          items={draft.params.outputs}
          min={1}
          max={CANVAS_FORMULA_LIMITS.outputs}
          make={output}
          onChange={(outputs) =>
            set({ ...draft, params: { ...draft.params, outputs } })
          }
          copy={copy}
          columns=""
          render={(out, i, edit) => (
            <div className="flex min-w-0 flex-col gap-3">
              <List
                label={copy("variables")}
                itemLabel={copy("variable")}
                items={out.variables}
                min={0}
                max={CANVAS_FORMULA_LIMITS.variables}
                make={(index) => ({
                  name: `v${index + 1}`,
                  ref: { datasetId: source, fieldId: "" },
                })}
                onChange={(variables) => edit({ ...out, variables })}
                copy={copy}
                columns={i > 0 ? "sm:grid-cols-3" : "sm:grid-cols-2"}
                render={(v, index, put) => {
                  // Later outputs may also read the ones before them.
                  const earlier = draft.params.outputs
                    .slice(0, i)
                    .map((o) => ({ value: o.fieldId, label: o.fieldId }));
                  return (
                    <>
                      <Text
                        label={`${copy("variable")} ${index + 1}`}
                        value={v.name}
                        onChange={(name) => put({ ...v, name })}
                      />
                      {i > 0 ? (
                        <Pick
                          label={copy("from")}
                          value={v.ref.datasetId}
                          options={[
                            { value: source, label: datasetLabel(source) },
                            { value: draft.id, label: copy("earlierResults") },
                          ]}
                          onChange={(datasetId) =>
                            put({ ...v, ref: { datasetId, fieldId: "" } })
                          }
                        />
                      ) : null}
                      {field(
                        `${copy("field")} · ${v.name || index + 1}`,
                        v.ref.fieldId,
                        (fieldId) => put({ ...v, ref: { ...v.ref, fieldId } }),
                        v.ref.datasetId === draft.id ? earlier : known,
                      )}
                    </>
                  );
                }}
              />
              <Text
                label={copy("expression")}
                value={out.expression}
                placeholder={
                  out.variables.length
                    ? out.variables
                        .map((v) => v.name)
                        .filter(Boolean)
                        .join(" + ")
                    : copy("expressionPlaceholder")
                }
                onChange={(expression) => edit({ ...out, expression })}
              />
              <div className="grid gap-2 sm:grid-cols-2">
                <Text
                  label={copy("outputName")}
                  value={out.fieldId}
                  onChange={(fieldId) => edit({ ...out, fieldId })}
                />
                <Text
                  label={copy("displayName")}
                  value={out.label ?? ""}
                  onChange={(label) =>
                    edit(
                      label
                        ? { ...out, label }
                        : {
                            fieldId: out.fieldId,
                            expression: out.expression,
                            variables: out.variables,
                          },
                    )
                  }
                />
              </div>
            </div>
          )}
        />
      );
    }
  }
}

export function CanvasTransformControls({
  card,
  fields,
  locale,
  datasetLabel = (id) => id,
  catalog,
  onChange,
  onCardChange,
}: {
  readonly card: DashboardCardV2;
  readonly fields: readonly BindableField[];
  readonly locale: Locale;
  /** Names a query or step the way the form does, instead of by its ID. */
  readonly datasetLabel?: (id: string) => string;
  /** Needed to edit formulas carried over from classic cards. */
  readonly catalog?: SourceCatalog;
  readonly onChange: (transforms: CanvasTransform[]) => void;
  readonly onCardChange?: (card: DashboardCardV2) => void;
}) {
  const messages: AppMessages = getRuntimeMessages(locale);
  const all = messages.customDashboards.canvas.transforms;
  const copy: Copy = (key) => all[key];
  const [draft, set] = useState<Step>();
  const [editing, setEditing] = useState<number>();
  const [issues, setIssues] = useState<ReturnType<typeof schemaIssues>>([]);
  const position = editing ?? card.transforms.length;
  const available = [
    ...card.queries,
    ...card.transforms.slice(0, position),
  ].map((item) => item.id);
  const inputOptions = available.map((id) => ({
    value: id,
    label: datasetLabel(id),
  }));
  const begin = (index?: number, step?: Step) => {
    setIssues([]);
    setEditing(index);
    set(
      step ??
        initial("formula", newEditorId("calc"), [
          card.transforms.at(-1)?.id ?? card.queries[0]?.id ?? "",
        ]),
    );
  };
  const apply = () => {
    if (!draft) return;
    const parsed = canvasTransformSchema.safeParse(draft);
    if (!parsed.success) {
      // Inside one step, "settings" adds nothing to where a problem is.
      setIssues(
        schemaIssues(
          parsed.error.issues.map((issue) => ({
            ...issue,
            path: issue.path[0] === "params" ? issue.path.slice(1) : issue.path,
          })),
          locale,
        ),
      );
      return;
    }
    if (draft.inputs.some((input) => !available.includes(input))) {
      setIssues([{ where: copy("input"), what: copy("inputMissing") }]);
      return;
    }
    onChange(
      editing === undefined
        ? [...card.transforms, parsed.data]
        : patch(card.transforms, editing, parsed.data),
    );
    setIssues([]);
    set(undefined);
  };
  const changeKind = (value: string) => {
    const kind = KINDS.find((item) => item === value);
    if (!draft || !kind) return;
    setIssues([]);
    set(initial(kind, draft.id, draft.inputs));
  };
  const setInput = (index: number, id: string) => {
    if (!draft) return;
    const inputs = [...draft.inputs];
    inputs[index] = id;
    if (draft.kind === "formula")
      set({
        ...draft,
        inputs: [id],
        params: {
          ...draft.params,
          outputs: draft.params.outputs.map((out) => ({
            ...out,
            variables: out.variables.map((v) =>
              v.ref.datasetId === draft.id
                ? v
                : { ...v, ref: { datasetId: id, fieldId: "" } },
            ),
          })),
        },
      });
    else set({ ...draft, inputs } as Step);
  };
  const kindLabel = (kind: string) =>
    KINDS.some((item) => item === kind) ? copy(kind as Kind) : kind;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Growing
        className="grid gap-3"
        empty={!card.transforms.length}
        pull="-mt-3"
      >
        {card.transforms.map((t, i) =>
          isLegacyFormula(t) && t.kind === "formula" ? (
            <Row key={t.id} id={t.id} className="grid min-w-0 gap-2">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="text-sm font-medium">
                  {formatI18nTemplate(copy("stepLabel"), { index: i + 1 })} ·{" "}
                  {copy("formula")}
                </span>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`${copy("remove")} · ${datasetLabel(t.id)}`}
                  onClick={() =>
                    onChange(card.transforms.filter((_, j) => j !== i))
                  }
                >
                  <RiDeleteBinLine />
                </Button>
              </div>
              {catalog && onCardChange ? (
                <CanvasLegacyFormulaControl
                  card={card}
                  transform={t}
                  catalog={catalog}
                  messages={messages}
                  onChange={onCardChange}
                />
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t.params.outputs[0]?.expression}
                </p>
              )}
            </Row>
          ) : editing === i && draft ? null : (
            <Row
              key={t.id}
              id={t.id}
              className="flex min-w-0 items-center gap-2 border border-border px-3 py-2"
            >
              <div className="grid min-w-0 grow gap-0.5">
                <span className="truncate text-sm">
                  {formatI18nTemplate(copy("stepLabel"), { index: i + 1 })} ·{" "}
                  {kindLabel(t.kind)}
                </span>
                <span className="truncate text-xs text-muted-foreground">
                  {formatI18nTemplate(copy("summary"), {
                    input: t.inputs.map(datasetLabel).join(" + "),
                  })}
                </span>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={Boolean(draft)}
                onClick={() => begin(i, t)}
              >
                <RiEditLine data-icon="inline-start" />
                {copy("edit")}
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={`${copy("remove")} · ${datasetLabel(t.id)}`}
                onClick={() => {
                  if (draft) set(undefined);
                  onChange(card.transforms.filter((_, j) => j !== i));
                }}
              >
                <RiDeleteBinLine />
              </Button>
            </Row>
          ),
        )}
      </Growing>
      <Reveal id={draft ? `draft-${editing ?? "new"}` : "idle"}>
        {draft ? (
          <div className="flex min-w-0 flex-col gap-4 border border-border p-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Pick
                label={copy("type")}
                value={draft.kind}
                options={KINDS.map((kind) => ({
                  value: kind,
                  label: copy(kind),
                }))}
                onChange={changeKind}
              />
              <Pick
                label={
                  draft.kind === "align" ? copy("leftInput") : copy("input")
                }
                value={draft.inputs[0] ?? ""}
                options={inputOptions}
                onChange={(id) => setInput(0, id)}
              />
              {draft.kind === "align" ? (
                <Pick
                  label={copy("rightInput")}
                  value={draft.inputs[1] ?? ""}
                  options={inputOptions}
                  onChange={(id) => setInput(1, id)}
                />
              ) : null}
              {draft.kind === "seriesSplit" ? (
                <Pick
                  label={copy("rankingInput")}
                  value={draft.inputs[1] ?? "none"}
                  options={[
                    { value: "none", label: copy("rankingSame") },
                    ...inputOptions.filter(
                      (option) => option.value !== draft.inputs[0],
                    ),
                  ]}
                  onChange={(id) =>
                    set(
                      id === "none"
                        ? {
                            ...draft,
                            inputs: draft.inputs.slice(0, 1),
                            params: { ...draft.params, ranking: undefined },
                          }
                        : {
                            ...draft,
                            inputs: [draft.inputs[0] ?? "", id],
                            params: {
                              ...draft.params,
                              ranking: draft.params.ranking ?? {
                                seriesField: "",
                                weightField: "",
                              },
                            },
                          },
                    )
                  }
                />
              ) : null}
            </div>
            <Reveal id={draft.kind} className="grid gap-4">
              <p className="text-xs text-muted-foreground">
                {all.about[draft.kind]}
                {fields.some((f) => f.datasetId === draft.inputs[0])
                  ? ""
                  : ` ${copy("fieldHints")}`}
              </p>
              <Parameters
                draft={draft}
                set={set}
                fields={fields}
                copy={copy}
                options={all.options}
                datasetLabel={datasetLabel}
              />
            </Reveal>
            <Reveal
              id={issues.length ? "issues" : "clean"}
              empty={!issues.length}
              pull="-mt-4"
            >
              <EditorIssueList issues={issues} locale={locale} showDetail />
            </Reveal>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" onClick={apply}>
                {editing === undefined ? copy("apply") : copy("save")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setIssues([]);
                  set(undefined);
                }}
              >
                {copy("cancel")}
              </Button>
            </div>
          </div>
        ) : (
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={card.transforms.length >= 16 || !card.queries.length}
              onClick={() => begin()}
            >
              <RiAddLine data-icon="inline-start" />
              {copy("add")}
            </Button>
          </div>
        )}
      </Reveal>
    </div>
  );
}

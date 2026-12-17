import { type ReactNode, useId, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";

import { CANVAS_FORMULA_LIMITS } from "@/lib/analytics/canvas-formula";
import {
  type CanvasTransform,
  canvasTransformSchema,
} from "@/lib/analytics/canvas-transforms-schema";
import type { DatasetColumn } from "@/lib/analytics/dataset";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

type TransformCopyKey =
  keyof AppMessages["customDashboards"]["canvas"]["transforms"];
type Copy = (key: TransformCopyKey) => string;
const kinds = [
  "formula",
  "sort",
  "filter",
  "group",
  "window",
  "pivot",
  "seriesSplit",
] as const;
type Kind = (typeof kinds)[number];
type StandardTransform = Extract<CanvasTransform, { kind: Kind }>;

function supported(t: CanvasTransform): t is StandardTransform {
  return (
    kinds.some((id) => id === t.kind) &&
    !(t.kind === "formula" && t.params.dialect === "legacy-af") &&
    !(t.kind === "seriesSplit" && t.params.ranking)
  );
}

const asc = () => ({
  fieldId: "",
  direction: "asc" as const,
  absent: "last" as const,
});
const pred = () => ({ fieldId: "", operator: "eq" as const, value: "" });
const measure = () => ({ operator: "sum" as const, fieldId: "", as: "total" });
const output = (index: number) => ({
  fieldId: `result_${index + 1}`,
  expression: "",
  variables: [],
});
const windowDefaults = {
  warmup: "null",
  gap: "availableOnly",
  ties: "competition",
} as const;

function initial(kind: Kind, id: string, input: string): StandardTransform {
  const base = { id, inputs: input ? [input] : [] };
  switch (kind) {
    case "formula":
      return {
        ...base,
        kind,
        params: { dialect: "expr-v1", outputs: [output(0)] },
      };
    case "sort":
      return { ...base, kind, params: { order: [asc()] } };
    case "filter":
      return { ...base, kind, params: { mode: "all", predicates: [pred()] } };
    case "group":
      return { ...base, kind, params: { keys: [], measures: [measure()] } };
    case "window":
      return {
        ...base,
        kind,
        params: {
          ...windowDefaults,
          operation: "rollingAvg",
          fieldId: "",
          as: "window_value",
          partitionBy: [],
          order: [asc()],
          frame: 3,
        },
      };
    case "pivot":
      return {
        ...base,
        kind,
        params: { rowFields: [], columnField: "", measures: [""] },
      };
    case "seriesSplit":
      return {
        ...base,
        kind,
        params: {
          seriesField: "",
          periodKeys: [],
          weightField: "",
          limit: 5,
          other: "off",
        },
      };
  }
}

const patch = <T,>(list: readonly T[], index: number, value: T) =>
  list.map((item, i) => (index === i ? value : item));
function Text({
  label,
  value,
  change,
  options,
}: {
  label: string;
  value: string;
  change: (v: string) => void;
  options?: readonly string[];
}) {
  const id = useId();
  return (
    <label className="grid min-w-0 gap-1 text-xs">
      {label}
      <Input
        aria-label={label}
        value={value}
        list={options?.length ? id : undefined}
        onChange={(e) => change(e.target.value)}
      />
      {options?.length ? (
        <datalist id={id}>
          {options.map((option) => (
            <option key={option} value={option} />
          ))}
        </datalist>
      ) : null}
    </label>
  );
}
function Choice<T extends string>({
  label,
  value,
  options,
  change,
  format,
}: {
  label: string;
  value: T;
  options: readonly T[];
  change: (v: T) => void;
  format?: (v: T) => string;
}) {
  return (
    <div className="grid min-w-0 gap-1 text-xs">
      <span>{label}</span>
      <Select
        value={value}
        onValueChange={(raw) => {
          const found = options.find((v) => v === raw);
          if (found !== undefined) change(found);
        }}
      >
        <SelectTrigger aria-label={label} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem value={option} key={option}>
              {format?.(option) ?? option}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
function Repeated<T>({
  label,
  items,
  min,
  max,
  change,
  make,
  render,
  copy,
}: {
  label: string;
  items: readonly T[];
  min: number;
  max: number;
  change: (v: T[]) => void;
  make: (index: number) => T;
  render: (v: T, i: number, edit: (v: T) => void) => ReactNode;
  copy: Copy;
}) {
  return (
    <fieldset className="grid min-w-0 gap-2">
      <legend className="text-xs font-medium">{label}</legend>
      {items.map((item, index) => (
        <div
          key={index}
          className="grid min-w-0 gap-2 border border-border p-2"
        >
          {render(item, index, (v) => change(patch(items, index, v)))}
          <Button
            size="sm"
            type="button"
            variant="ghost"
            disabled={items.length <= min}
            onClick={() => change(items.filter((_, i) => i !== index))}
          >
            {copy("remove")} · {label} {index + 1}
          </Button>
        </div>
      ))}
      <Button
        size="sm"
        type="button"
        variant="outline"
        disabled={items.length >= max}
        onClick={() => change([...items, make(items.length)])}
      >
        + {label}
      </Button>
    </fieldset>
  );
}

type Fields = readonly { datasetId: string; column: DatasetColumn }[];
type DraftProps = {
  draft: StandardTransform;
  set: (t: StandardTransform) => void;
  fields: Fields;
  copy: Copy;
};
function Parameters({ draft, set, fields, copy }: DraftProps) {
  const source = draft.inputs[0] ?? "";
  const sourceFields = fields.filter((f) => f.datasetId === source);
  const ids = sourceFields.map((f) => f.column.id);
  const field = (
    label: TransformCopyKey,
    value: string,
    change: (v: string) => void,
  ) => <Text label={copy(label)} value={value} change={change} options={ids} />;
  const keys = (
    values: string[],
    change: (v: string[]) => void,
    minimum = 0,
    label: "key" | "field" = "key",
  ) => (
    <Repeated
      label={copy(label)}
      items={values}
      min={minimum}
      max={16}
      make={() => ""}
      change={change}
      copy={copy}
      render={(v, _, edit) => field(label, v, edit)}
    />
  );
  const order = (
    values: Extract<CanvasTransform, { kind: "sort" }>["params"]["order"],
    change: (v: typeof values) => void,
  ) => (
    <Repeated
      label={copy("order")}
      items={values}
      min={1}
      max={8}
      make={asc}
      change={change}
      copy={copy}
      render={(v, _, edit) => (
        <div className="grid gap-2 sm:grid-cols-3">
          {field("field", v.fieldId, (fieldId) => edit({ ...v, fieldId }))}
          <Choice
            label={copy("direction")}
            value={v.direction}
            options={["asc", "desc"]}
            change={(direction) => edit({ ...v, direction })}
          />
          <Choice
            label={copy("absent")}
            value={v.absent}
            options={["first", "last"]}
            change={(absent) => edit({ ...v, absent })}
          />
        </div>
      )}
    />
  );
  const num = (
    label: TransformCopyKey,
    value: number,
    change: (v: number) => void,
  ) => (
    <label className="grid gap-1 text-xs">
      {copy(label)}
      <Input
        type="number"
        aria-label={copy(label)}
        min={1}
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => change(e.target.valueAsNumber)}
      />
    </label>
  );
  switch (draft.kind) {
    case "sort":
      return order(draft.params.order, (order) =>
        set({ ...draft, params: { order } }),
      );
    case "filter":
      return (
        <>
          <Choice
            label={copy("operation")}
            value={draft.params.mode}
            options={["all", "any"]}
            change={(mode) =>
              set({ ...draft, params: { ...draft.params, mode } })
            }
          />
          <Repeated
            label={copy("field")}
            items={draft.params.predicates}
            min={1}
            max={12}
            make={pred}
            change={(predicates) =>
              set({ ...draft, params: { ...draft.params, predicates } })
            }
            copy={copy}
            render={(p, _, edit) => (
              <>
                {field("field", p.fieldId, (fieldId) =>
                  edit({ ...p, fieldId }),
                )}
                <Choice
                  label={copy("operation")}
                  value={p.operator}
                  options={[
                    "eq",
                    "ne",
                    "gt",
                    "ge",
                    "lt",
                    "le",
                    "isNull",
                    "isMissing",
                    "isPresent",
                  ]}
                  change={(operator) =>
                    edit(
                      operator === "isNull" ||
                        operator === "isMissing" ||
                        operator === "isPresent"
                        ? { fieldId: p.fieldId, operator }
                        : {
                            fieldId: p.fieldId,
                            operator,
                            value: "value" in p ? p.value : "",
                          },
                    )
                  }
                />
                {"value" in p ? (
                  <>
                    <Choice
                      label={copy("valueType")}
                      value={
                        typeof p.value === "number"
                          ? "number"
                          : typeof p.value === "boolean"
                            ? "boolean"
                            : "text"
                      }
                      options={["text", "number", "boolean"]}
                      change={(type) =>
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
                      <Choice
                        label={copy("value")}
                        value={p.value ? "true" : "false"}
                        options={["true", "false"]}
                        change={(v) => edit({ ...p, value: v === "true" })}
                      />
                    ) : typeof p.value === "number" ? (
                      num("value", p.value, (value) => edit({ ...p, value }))
                    ) : (
                      <Text
                        label={copy("value")}
                        value={p.value}
                        change={(value) => edit({ ...p, value })}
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
          {keys(draft.params.keys, (keys) =>
            set({ ...draft, params: { ...draft.params, keys } }),
          )}
          <Repeated
            label={copy("output")}
            items={draft.params.measures}
            min={1}
            max={12}
            make={measure}
            change={(measures) =>
              set({ ...draft, params: { ...draft.params, measures } })
            }
            copy={copy}
            render={(m, _, edit) => (
              <>
                <Choice
                  label={copy("operation")}
                  value={m.operator}
                  options={[
                    "countRows",
                    "countPresent",
                    "countDistinct",
                    "sum",
                    "avg",
                    "min",
                    "max",
                  ]}
                  change={(operator) =>
                    edit(
                      operator === "countRows"
                        ? { operator, as: m.as }
                        : { ...m, operator, fieldId: m.fieldId ?? "" },
                    )
                  }
                />
                {m.operator !== "countRows"
                  ? field("field", m.fieldId ?? "", (fieldId) =>
                      edit({ ...m, fieldId }),
                    )
                  : null}
                <Text
                  label={copy("output")}
                  value={m.as}
                  change={(as) => edit({ ...m, as })}
                />
              </>
            )}
          />
        </>
      );
    case "window": {
      const p = draft.params;
      const change = (params: typeof p) => set({ ...draft, params });
      return (
        <>
          <Choice
            label={copy("operation")}
            value={p.operation}
            options={[
              "rollingAvg",
              "rollingSum",
              "cumulativeSum",
              "difference",
              "rateOfChange",
              "lag",
              "lead",
              "rank",
            ]}
            change={(operation) =>
              change({
                ...p,
                operation,
                frame:
                  operation === "rollingAvg" || operation === "rollingSum"
                    ? (p.frame ?? 3)
                    : undefined,
                offset: ["difference", "rateOfChange", "lag", "lead"].includes(
                  operation,
                )
                  ? (p.offset ?? 1)
                  : undefined,
                gap: operation === "rank" ? "availableOnly" : p.gap,
                bucketEndField:
                  operation === "rank" ? undefined : p.bucketEndField,
              })
            }
          />
          {field("field", p.fieldId, (fieldId) => change({ ...p, fieldId }))}
          <Text
            label={copy("output")}
            value={p.as}
            change={(as) => change({ ...p, as })}
          />
          {p.frame !== undefined
            ? num("limit", p.frame, (frame) => change({ ...p, frame }))
            : null}
          {p.offset !== undefined
            ? num("limit", p.offset, (offset) => change({ ...p, offset }))
            : null}
          {keys(p.partitionBy, (partitionBy) => change({ ...p, partitionBy }))}
          {order(p.order, (order) => change({ ...p, order }))}
        </>
      );
    }
    case "pivot":
      return (
        <>
          {field("field", draft.params.columnField, (columnField) =>
            set({ ...draft, params: { ...draft.params, columnField } }),
          )}
          {keys(draft.params.rowFields, (rowFields) =>
            set({ ...draft, params: { ...draft.params, rowFields } }),
          )}
          {keys(
            draft.params.measures,
            (measures) =>
              set({ ...draft, params: { ...draft.params, measures } }),
            1,
            "field",
          )}
        </>
      );
    case "seriesSplit":
      return (
        <>
          {field("key", draft.params.seriesField, (seriesField) =>
            set({ ...draft, params: { ...draft.params, seriesField } }),
          )}
          {field("field", draft.params.weightField, (weightField) =>
            set({ ...draft, params: { ...draft.params, weightField } }),
          )}
          {keys(draft.params.periodKeys, (periodKeys) =>
            set({ ...draft, params: { ...draft.params, periodKeys } }),
          )}
          {num("limit", draft.params.limit, (limit) =>
            set({ ...draft, params: { ...draft.params, limit } }),
          )}
          <Choice
            label={copy("operation")}
            value={draft.params.other}
            options={["off", "verified"]}
            change={(other) =>
              set({ ...draft, params: { ...draft.params, other } })
            }
          />
        </>
      );
    case "formula":
      return (
        <Repeated
          label={copy("output")}
          items={draft.params.outputs}
          min={1}
          max={CANVAS_FORMULA_LIMITS.outputs}
          make={output}
          change={(outputs) =>
            set({ ...draft, params: { ...draft.params, outputs } })
          }
          copy={copy}
          render={(out, i, edit) => (
            <>
              <Text
                label={copy("output")}
                value={out.fieldId}
                change={(fieldId) => edit({ ...out, fieldId })}
              />
              <Text
                label={copy("expression")}
                value={out.expression}
                change={(expression) => edit({ ...out, expression })}
                options={
                  out.variables.length
                    ? [
                        out.variables
                          .map((v) => v.name)
                          .filter(Boolean)
                          .join(" + "),
                      ]
                    : undefined
                }
              />
              <Repeated
                label={copy("operand")}
                items={out.variables}
                min={0}
                max={CANVAS_FORMULA_LIMITS.variables}
                make={(index) => ({
                  name: `value_${index + 1}`,
                  ref: { datasetId: source, fieldId: "" },
                })}
                change={(variables) => edit({ ...out, variables })}
                copy={copy}
                render={(v, _, put) => (
                  <>
                    <Text
                      label={copy("operand")}
                      value={v.name}
                      change={(name) => put({ ...v, name })}
                    />
                    <Choice
                      label={copy("input")}
                      value={v.ref.datasetId}
                      options={
                        i > 0
                          ? [source, draft.id].filter(Boolean)
                          : [source].filter(Boolean)
                      }
                      change={(datasetId) =>
                        put({ ...v, ref: { datasetId, fieldId: "" } })
                      }
                    />
                    <Text
                      label={copy("field")}
                      value={v.ref.fieldId}
                      options={
                        v.ref.datasetId === draft.id
                          ? draft.params.outputs
                              .slice(0, i)
                              .map((o) => o.fieldId)
                          : ids
                      }
                      change={(fieldId) =>
                        put({ ...v, ref: { ...v.ref, fieldId } })
                      }
                    />
                  </>
                )}
              />
            </>
          )}
        />
      );
  }
}

export function CanvasTransformControls({
  card,
  fields,
  locale,
  onChange,
}: {
  card: DashboardCardV2;
  fields: Fields;
  locale: Locale;
  onChange: (transforms: CanvasTransform[]) => void;
}) {
  const messages: AppMessages = getRuntimeMessages(locale);
  const copy: Copy = (key) => messages.customDashboards.canvas.transforms[key];
  const [draft, set] = useState<StandardTransform>();
  const [editing, setEditing] = useState<number>();
  const [error, setError] = useState("");
  const available = [...card.queries, ...card.transforms.slice(0, editing)].map(
    (item) => item.id,
  );
  const begin = (index?: number, t?: StandardTransform) => {
    setError("");
    setEditing(index);
    set(
      t ??
        initial("formula", newEditorId("derived"), card.queries[0]?.id ?? ""),
    );
  };
  const apply = () => {
    if (!draft) return;
    const parsed = canvasTransformSchema.safeParse(draft);
    if (!parsed.success) {
      setError(
        parsed.error.issues
          .map((e) => `${e.path.join(".")}: ${e.message}`)
          .join("; "),
      );
      return;
    }
    if (
      !available.includes(draft.inputs[0] ?? "") ||
      [...card.queries, ...card.transforms].some(
        (t, index) =>
          t.id === draft.id &&
          index !==
            (editing === undefined ? -1 : card.queries.length + editing),
      )
    ) {
      setError(copy("id"));
      return;
    }
    onChange(
      editing === undefined
        ? [...card.transforms, parsed.data]
        : patch(card.transforms, editing, parsed.data),
    );
    set(undefined);
  };
  return (
    <div className="grid min-w-0 gap-2">
      {card.transforms.map((t, i) => (
        <div
          key={t.id}
          className="flex flex-wrap items-center gap-2 border border-border p-2"
        >
          <span className="grow break-all text-sm">
            {supported(t) ? copy(t.kind) : t.kind} · {t.id}
          </span>
          {supported(t) ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => begin(i, t)}
            >
              {copy("edit")}
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">
              {copy("advanced")}
            </span>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              if (draft) set(undefined);
              onChange(card.transforms.filter((_, j) => j !== i));
            }}
          >
            {copy("remove")}
          </Button>
        </div>
      ))}
      {!draft ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={card.transforms.length >= 16 || !card.queries.length}
          onClick={() => begin()}
        >
          {copy("add")}
        </Button>
      ) : (
        <div className="grid gap-3 border border-border p-2">
          <Choice
            label={copy("type")}
            value={draft.kind}
            options={kinds}
            format={copy}
            change={(kind) => {
              setError("");
              set(initial(kind, draft.id, draft.inputs[0] ?? ""));
            }}
          />
          <Choice
            label={copy("input")}
            value={draft.inputs[0] ?? ""}
            options={available}
            change={(id) =>
              set(
                draft.kind === "formula"
                  ? {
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
                    }
                  : { ...draft, inputs: [id] },
              )
            }
          />
          <Input aria-label={copy("id")} value={draft.id} readOnly />
          {fields.some((f) => f.datasetId === draft.inputs[0]) ? null : (
            <p className="text-xs text-muted-foreground">
              {copy("fieldHints")}
            </p>
          )}
          <Parameters draft={draft} set={set} fields={fields} copy={copy} />
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex gap-2">
            <Button type="button" size="sm" onClick={apply}>
              {copy("apply")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => set(undefined)}
            >
              {copy("cancel")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

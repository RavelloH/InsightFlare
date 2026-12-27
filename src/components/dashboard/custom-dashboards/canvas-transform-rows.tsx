import { Fragment } from "react";

import {
  CANVAS_SORT_MAX_ROWS,
  type CoarserTimeInterval,
  coarserTimeIntervals,
  groupCompanionFields,
} from "@/lib/analytics/canvas-transforms-schema";

import type { ParameterKit } from "./canvas-transform-kit";
import type { Step } from "./canvas-transform-parts";
import {
  asc,
  List,
  measure,
  NumberField,
  Pick,
  predicate,
  Text,
} from "./canvas-transform-parts";

type KindProps<K extends Step["kind"]> = {
  readonly draft: Extract<Step, { kind: K }>;
  readonly set: (step: Step) => void;
  readonly kit: ParameterKit;
};

export function SortParameters({ draft, set, kit }: KindProps<"sort">) {
  const { copy, order } = kit;
  return (
    <>
      {order(draft.params.order, (order) =>
        set({ ...draft, params: { ...draft.params, order } }),
      )}
      <NumberField
        label={copy("sortLimit")}
        min={1}
        max={CANVAS_SORT_MAX_ROWS}
        value={draft.params.limit}
        onChange={(limit) =>
          set({
            ...draft,
            params: {
              order: draft.params.order,
              ...(Number.isNaN(limit) ? {} : { limit }),
            },
          })
        }
      />
      <p className="text-xs text-muted-foreground">{copy("sortLimitHint")}</p>
    </>
  );
}

type Conditions = Extract<Step, { kind: "filter" }>["params"];

export function FilterParameters({ draft, set, kit }: KindProps<"filter">) {
  return (
    <ConditionParameters
      value={draft.params}
      onChange={(params) => set({ ...draft, params })}
      kit={kit}
    />
  );
}

/** One editor for the row conditions of a filter and of a summary. */
function ConditionParameters({
  value,
  onChange,
  kit,
  label = kit.copy("field"),
}: {
  readonly value: Conditions;
  readonly onChange: (value: Conditions) => void;
  readonly kit: ParameterKit;
  readonly label?: string;
}) {
  const { copy, field, choose } = kit;
  return (
    <>
      <Pick
        label={copy("match")}
        value={value.mode}
        options={choose("mode", ["all", "any"])}
        onChange={(mode) =>
          onChange({ ...value, mode: mode === "any" ? "any" : "all" })
        }
      />
      <List
        label={copy("conditions")}
        itemLabel={copy("condition")}
        items={value.predicates}
        min={1}
        max={12}
        make={predicate}
        onChange={(predicates) => onChange({ ...value, predicates })}
        copy={copy}
        columns="sm:grid-cols-2"
        render={(p, index, edit) => (
          <>
            {field(`${label} ${index + 1}`, p.fieldId, (fieldId) =>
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
                  options={choose("valueType", ["text", "number", "boolean"])}
                  onChange={(type) =>
                    edit({
                      ...p,
                      value:
                        type === "number" ? 0 : type === "boolean" ? false : "",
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
}

/** What to call the second field of a summary, which depends on its use. */
const companionLabel = (operator: string, name: string) =>
  name === "denominatorFieldId"
    ? "divideBy"
    : name === "meanFieldId"
      ? "averageField"
      : operator === "pooledVariance"
        ? "countField"
        : "weightBy";

/** Two branches of one query need no names; separate queries do. */
export function UnionParameters({ draft, set, kit }: KindProps<"union">) {
  const { copy, choose } = kit;
  const { source } = draft.params;
  const change = (next: typeof source) =>
    set({
      ...draft,
      params: { mode: "append", ...(next ? { source: next } : {}) },
    });
  return (
    <>
      <Pick
        label={copy("appendSource")}
        value={source ? "named" : "unnamed"}
        options={choose("appendSource", ["unnamed", "named"])}
        onChange={(mode) =>
          change(
            mode === "named"
              ? (source ?? { as: "source", labels: ["", ""] })
              : undefined,
          )
        }
      />
      {source ? (
        <>
          <p className="text-xs text-muted-foreground">
            {copy("appendSourceHint")}
          </p>
          <div className="grid gap-3 sm:grid-cols-3">
            <Text
              label={copy("appendFirst")}
              value={source.labels[0]}
              onChange={(name) =>
                change({ ...source, labels: [name, source.labels[1]] })
              }
            />
            <Text
              label={copy("appendSecond")}
              value={source.labels[1]}
              onChange={(name) =>
                change({ ...source, labels: [source.labels[0], name] })
              }
            />
            <Text
              label={copy("outputName")}
              value={source.as}
              onChange={(as) => change({ ...source, as })}
            />
          </div>
        </>
      ) : null}
    </>
  );
}

export function GapFillParameters({ draft, set, kit }: KindProps<"gapFill">) {
  const { copy, field, choose, known, times } = kit;
  const p = draft.params;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {field(
        copy("timeField"),
        p.timeField,
        (timeField) => set({ ...draft, params: { ...p, timeField } }),
        times.length
          ? known.filter(({ value }) => times.some(({ id }) => id === value))
          : known,
      )}
      <Pick
        label={copy("missingPeriods")}
        value={p.missing}
        options={choose("missingPeriods", [
          "empty",
          "previous",
          "next",
          "linear",
        ])}
        onChange={(value) => {
          const missing = (
            ["empty", "previous", "next", "linear"] as const
          ).find((item) => item === value);
          if (missing) set({ ...draft, params: { ...p, missing } });
        }}
      />
    </div>
  );
}

export function GroupParameters({ draft, set, kit }: KindProps<"group">) {
  const {
    copy,
    field,
    choose,
    fieldList,
    known,
    additive,
    averageable,
    times,
  } = kit;
  const schemaKnown = known.length > 0;
  const { time } = draft.params;
  const key = times.find(({ id }) => draft.params.keys.includes(id));
  const longer = key ? coarserTimeIntervals(key.interval) : [];
  return (
    <>
      {fieldList(copy("groupBy"), copy("key"), draft.params.keys, (keys) => {
        const { time: _time, ...params } = draft.params;
        set({
          ...draft,
          params: {
            ...params,
            ...(time && keys.includes(time.fieldId) ? { time } : {}),
            keys,
          },
        });
      })}
      {longer.length || time ? (
        <Pick
          label={copy("timeStep")}
          value={time?.interval ?? "asQueried"}
          options={choose("timeStep", ["asQueried", ...longer])}
          onChange={(value) => {
            const { time: _time, ...params } = draft.params;
            const interval = longer.find(
              (item): item is CoarserTimeInterval => item === value,
            );
            set({
              ...draft,
              params: {
                ...params,
                ...(interval && key
                  ? { time: { fieldId: key.id, interval } }
                  : {}),
              },
            });
          }}
        />
      ) : null}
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
                "weightedAvg",
                "ratioOfSums",
                "pooledVariance",
                "min",
                "max",
                "countRows",
                "countPresent",
                "countDistinct",
              ])}
              onChange={(operator) => {
                const {
                  fieldId = "",
                  weightFieldId = "",
                  denominatorFieldId = "",
                  meanFieldId = "",
                  ...rest
                } = m;
                if (operator === "countRows") edit({ ...rest, operator });
                else if (operator === "weightedAvg")
                  edit({ ...rest, operator, fieldId, weightFieldId });
                else if (operator === "ratioOfSums")
                  edit({ ...rest, operator, fieldId, denominatorFieldId });
                else if (operator === "pooledVariance")
                  edit({
                    ...rest,
                    operator,
                    fieldId,
                    meanFieldId,
                    weightFieldId,
                  });
                else if (
                  operator === "sum" ||
                  operator === "avg" ||
                  operator === "min" ||
                  operator === "max" ||
                  operator === "countPresent" ||
                  operator === "countDistinct"
                )
                  edit({ ...rest, operator, fieldId });
              }}
            />
            {m.operator !== "countRows" ? (
              field(
                `${copy("field")} ${index + 1}`,
                m.fieldId ?? "",
                (fieldId) => edit({ ...m, fieldId }),
                m.operator === "sum" || m.operator === "ratioOfSums"
                  ? additive
                  : m.operator === "avg"
                    ? averageable
                    : known,
                schemaKnown,
              )
            ) : (
              <span />
            )}
            <Text
              label={copy("outputName")}
              value={m.as}
              onChange={(as) => edit({ ...m, as })}
            />
            {groupCompanionFields(m.operator).map((name) => (
              <Fragment key={name}>
                {field(
                  `${copy(companionLabel(m.operator, name))} ${index + 1}`,
                  m[name] ?? "",
                  (id) => edit({ ...m, [name]: id }),
                  name === "weightFieldId" || name === "denominatorFieldId"
                    ? additive
                    : known,
                  schemaKnown,
                )}
              </Fragment>
            ))}
            <div className="grid gap-3 sm:col-span-3">
              <Pick
                label={`${copy("rowsIncluded")} ${index + 1}`}
                value={m.where ? "matching" : "every"}
                options={choose("rowsIncluded", ["every", "matching"])}
                onChange={(rows) => {
                  const { where, ...rest } = m;
                  edit(
                    rows === "matching"
                      ? {
                          ...rest,
                          where: where ?? {
                            mode: "all",
                            predicates: [predicate()],
                          },
                        }
                      : rest,
                  );
                }}
              />
              {m.where ? (
                <ConditionParameters
                  value={m.where}
                  onChange={(where) => edit({ ...m, where })}
                  kit={kit}
                  label={`${copy("conditionField")} ${index + 1} ·`}
                />
              ) : null}
            </div>
          </>
        )}
      />
    </>
  );
}

export function WindowParameters({ draft, set, kit }: KindProps<"window">) {
  const {
    copy,
    field,
    choose,
    fieldList,
    order,
    known,
    additive,
    averageable,
  } = kit;
  const schemaKnown = known.length > 0;
  const p = draft.params;
  const change = (params: typeof p) => set({ ...draft, params });
  const rolling = p.operation === "rollingAvg" || p.operation === "rollingSum";
  const summingOperation =
    p.operation === "rollingSum" || p.operation === "cumulativeSum";
  const averagingOperation =
    p.operation === "rollingAvg" || p.operation === "cumulativeAvg";
  const offsetBased = ["difference", "rateOfChange", "lag", "lead"].includes(
    p.operation,
  );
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
            "cumulativeAvg",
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
                "cumulativeAvg",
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
        {field(
          copy("field"),
          p.fieldId,
          (fieldId) => change({ ...p, fieldId }),
          summingOperation
            ? additive
            : averagingOperation
              ? averageable
              : known,
          schemaKnown,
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
                      order: [{ ...(p.order[0] ?? asc()), direction: "asc" }],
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
          ? field(copy("bucketEnd"), p.bucketEndField ?? "", (bucketEndField) =>
              change({ ...p, bucketEndField }),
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

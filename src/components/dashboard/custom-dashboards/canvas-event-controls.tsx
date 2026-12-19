import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { RiAddLine, RiCloseLine } from "@remixicon/react";

import {
  type DashboardQueryV2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { EventFieldRef } from "@/lib/edge/analytics/contract/operations/events";
import type { Locale } from "@/lib/i18n/config";

import { canvasCopy, canvasValueLabel } from "./canvas-editor-copy";
import { Growing, Reveal, Row } from "./canvas-editor-motion";
import { Choice, type Option, TextField } from "./canvas-form-parts";

type Explore = Extract<DashboardQueryV2, { kind: "explore" }>;
type EventDefinition = Extract<Explore["definition"], { source: "event" }>;
type ValueType = "string" | "number" | "boolean";
type VisitField = Extract<EventFieldRef, { kind: "visit" }>["field"];

const COUNT_OPS = ["event", "visit", "session", "visitor"] as const;
const NUMERIC_OPS = ["sum", "avg", "min", "max"] as const;
const MEASURE_OPS = [...COUNT_OPS, ...NUMERIC_OPS, "distinct"] as const;
type MeasureOp = (typeof MEASURE_OPS)[number];
const VISIT_FIELDS: readonly VisitField[] = [
  "pathname",
  "title",
  "hostname",
  "country",
  "region",
  "city",
  "browser",
  "os",
  "deviceType",
];
const FIELD_CHOICES = [
  "key",
  "source",
  "occurredAt",
  ...VISIT_FIELDS.map((field) => `visit.${field}`),
  "property",
];
const SCALAR_STATS = {
  median: { operation: "median" },
  p90: { operation: "percentile", percentile: 0.9 },
  p95: { operation: "percentile", percentile: 0.95 },
  p99: { operation: "percentile", percentile: 0.99 },
  stddev_sample: { operation: "stddev_sample" },
  iqr: { operation: "iqr" },
  range: { operation: "range" },
} as const;
const DISTRIBUTIONS = ["histogram", "density", "cdf", "box_summary"] as const;
const BINNED = ["histogram", "density", "cdf"] as const;
const STAT_KINDS = [...Object.keys(SCALAR_STATS), ...DISTRIBUTIONS];
const BINS = [6, 8, 10, 12, 16, 20, 24, 32];
const DEFAULT_BINS = 12;
const ROLLUPS = ["count", "sum", "avg", "min", "max"] as const;
const BUCKETS = ["minute", "hour", "day", "week", "month"] as const;
const VALUE_TYPES: readonly ValueType[] = ["string", "number", "boolean"];
const MAX_COLUMNS = 5;
const MAX_DIMENSIONS = 3;

/** What the user typed for a field; a property is not usable until it has a path. */
interface FieldDraft {
  readonly choice: string;
  readonly path: string;
  readonly valueType: ValueType;
}
interface MeasureRow {
  readonly id: string;
  readonly op: MeasureOp;
  readonly field: FieldDraft;
}
interface StatRow {
  readonly id: string;
  readonly kind: string;
  readonly path: string;
  readonly bins: number;
  /** A statistic the form has no controls for stays in the query untouched. */
  readonly raw?: NonNullable<EventDefinition["statistics"]>[number];
}
interface DimRow {
  readonly id: string;
  readonly field: FieldDraft;
}
interface Rows {
  readonly measures: readonly MeasureRow[];
  readonly stats: readonly StatRow[];
  readonly dims: readonly DimRow[];
}

const emptyField = (choice: string): FieldDraft => ({
  choice,
  path: "",
  valueType: "string",
});

/** "amount" and "/amount" both mean the top-level property. */
export function propertyPath(input: string) {
  const path = input.trim();
  if (!path) return "";
  return path.startsWith("/") ? path : `/${path}`;
}

function toRef(draft: FieldDraft): EventFieldRef | null {
  if (draft.choice === "property") {
    const path = propertyPath(draft.path);
    return path.length >= 2
      ? { kind: "property", path, valueType: draft.valueType }
      : null;
  }
  if (draft.choice.startsWith("visit."))
    return {
      kind: "visit",
      field: draft.choice.slice("visit.".length) as VisitField,
    };
  return {
    kind: "event",
    field: draft.choice as "key" | "source" | "occurredAt",
  };
}
function fromRef(ref: EventFieldRef): FieldDraft {
  if (ref.kind === "property")
    return { choice: "property", path: ref.path, valueType: ref.valueType };
  return {
    ...emptyField(ref.kind === "visit" ? `visit.${ref.field}` : ref.field),
  };
}

function measureRow(measure: EventDefinition["measures"][number]): MeasureRow {
  if (measure.operation === "count")
    return {
      id: measure.id,
      op: measure.entity,
      field: emptyField("property"),
    };
  if (measure.operation === "count_distinct")
    return { id: measure.id, op: "distinct", field: fromRef(measure.field) };
  return {
    id: measure.id,
    op: measure.operation,
    field: {
      choice: "property",
      path: measure.field.path,
      valueType: "number",
    },
  };
}
function toMeasure(
  row: MeasureRow,
): EventDefinition["measures"][number] | null {
  const op = row.op;
  if (op === "event" || op === "visit" || op === "session" || op === "visitor")
    return { id: row.id, operation: "count", entity: op };
  if (op === "distinct") {
    const ref = toRef(row.field);
    return ref ? { id: row.id, operation: "count_distinct", field: ref } : null;
  }
  const ref = toRef({ ...row.field, choice: "property", valueType: "number" });
  return ref && ref.kind === "property" && ref.valueType === "number"
    ? { id: row.id, operation: op, field: { ...ref, valueType: "number" } }
    : null;
}

function statRow(stat: NonNullable<EventDefinition["statistics"]>[number]) {
  const base = {
    id: stat.id,
    path: stat.field.path,
    bins: DEFAULT_BINS,
  };
  const key = (Object.entries(SCALAR_STATS) as [string, object][]).find(
    ([, spec]) => {
      const operation = (spec as { operation: string }).operation;
      return (
        operation === stat.operation &&
        (operation !== "percentile" ||
          ("percentile" in stat &&
            (spec as { percentile: number }).percentile === stat.percentile))
      );
    },
  )?.[0];
  if (key) return { ...base, kind: key };
  if (
    (stat.operation === "histogram" ||
      stat.operation === "density" ||
      stat.operation === "cdf") &&
    stat.edges === undefined
  )
    return { ...base, kind: stat.operation, bins: stat.bins ?? DEFAULT_BINS };
  if (stat.operation === "box_summary") return { ...base, kind: "box_summary" };
  return { ...base, kind: stat.operation, raw: stat };
}
function toStat(
  row: StatRow,
): NonNullable<EventDefinition["statistics"]>[number] | null {
  if (row.raw) return row.raw;
  const path = propertyPath(row.path);
  if (path.length < 2) return null;
  const field = { kind: "property", path, valueType: "number" } as const;
  if (Object.hasOwn(SCALAR_STATS, row.kind))
    return {
      id: row.id,
      field,
      ...SCALAR_STATS[row.kind as keyof typeof SCALAR_STATS],
    };
  if (row.kind === "box_summary")
    return { id: row.id, field, operation: "box_summary" };
  if ((BINNED as readonly string[]).includes(row.kind))
    return {
      id: row.id,
      field,
      operation: row.kind as (typeof BINNED)[number],
      bins: row.bins,
    };
  return null;
}
const isDistribution = (row: StatRow) =>
  (DISTRIBUTIONS as readonly string[]).includes(row.kind) ||
  row.raw?.operation === "histogram_2d";

function dimRow(dim: EventDefinition["dimensions"][number]): DimRow {
  return { id: dim.id, field: fromRef(dim.field) };
}

function rowsOf(definition: EventDefinition): Rows {
  return {
    measures: definition.measures.map(measureRow),
    stats: (definition.statistics ?? []).map(statRow),
    dims: definition.dimensions.map(dimRow),
  };
}

function freeId(base: string, taken: Iterable<string>) {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1)
    if (!used.has(`${base}_${n}`)) return `${base}_${n}`;
}
const dimBase = (choice: string) =>
  choice === "key"
    ? "event_name"
    : choice === "occurredAt"
      ? "time"
      : choice.startsWith("visit.")
        ? choice.slice("visit.".length)
        : choice;

const isTime = (dim: DimRow) => dim.field.choice === "occurredAt";

/**
 * Custom events, explored. Measures, statistics and groupings are edited as
 * rows; a row with a property but no path yet stays in the form and joins the
 * query once it is complete.
 */
export function EventControls({
  query,
  locale,
  onChange,
}: {
  readonly query: Explore & { definition: EventDefinition };
  readonly locale: Locale;
  readonly onChange: (query: Explore) => void;
}) {
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const value = (key: string) => canvasValueLabel(key, locale);
  const definition = query.definition;
  const [rows, setRows] = useState<Rows>(() => rowsOf(definition));
  const [interval, setInterval] = useState<(typeof BUCKETS)[number]>(
    definition.interval ?? "day",
  );
  const [targets, setTargets] = useState(() =>
    (definition.eventTargets ?? [])
      .filter((target) => typeof target === "string")
      .join(", "),
  );
  const [issue, setIssue] = useState<string>();

  const distribution = rows.stats.some(isDistribution);
  const allIds = (next: Rows) => [
    ...next.measures.map(({ id }) => id),
    ...next.stats.map(({ id }) => id),
    ...next.dims.map(({ id }) => id),
  ];

  /** Applies the rows to the query when each of them is complete. */
  const commit = (
    next: Rows,
    nextInterval = interval,
    rollup = definition.statisticRollup,
  ) => {
    setRows(next);
    const measures = next.measures.map(toMeasure);
    const stats = next.stats.map(toStat);
    const dims = next.dims.map((row) => {
      const ref = toRef(row.field);
      return ref ? { id: row.id, field: ref } : null;
    });
    if (
      measures.some((item) => !item) ||
      stats.some((item) => !item) ||
      dims.some((item) => !item)
    ) {
      setIssue(undefined);
      return;
    }
    const nextDistribution = next.stats.some(isDistribution);
    const sortable = new Set([
      ...next.dims.map(({ id }) => id),
      ...next.measures.map(({ id }) => id),
      ...next.stats.filter((row) => !isDistribution(row)).map(({ id }) => id),
    ]);
    const sort =
      definition.sort && sortable.has(definition.sort.id) && !nextDistribution
        ? definition.sort
        : undefined;
    const statistics = stats.flatMap((item) => (item ? [item] : []));
    const parsed = dashboardQueryV2Schema.safeParse({
      ...query,
      definition: {
        ...definition,
        measures: measures.flatMap((item) => (item ? [item] : [])),
        statistics: statistics.length ? statistics : undefined,
        statisticRollup: statistics.length ? rollup : undefined,
        dimensions: dims.flatMap((item) => (item ? [item] : [])),
        interval: next.dims.some(isTime) ? nextInterval : undefined,
        sort,
      },
    });
    if (parsed.success && parsed.data.kind === "explore") {
      setIssue(undefined);
      onChange(parsed.data);
    } else setIssue(copy("invalid"));
  };
  const applyTargets = (text: string) => {
    if (
      (definition.eventTargets ?? []).some(
        (target) => typeof target !== "string",
      )
    )
      return;
    const list = text
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const parsed = dashboardQueryV2Schema.safeParse({
      ...query,
      definition: {
        ...definition,
        eventTargets: list.length ? list : undefined,
      },
    });
    if (parsed.success && parsed.data.kind === "explore") {
      setIssue(undefined);
      onChange(parsed.data);
    } else setIssue(copy("invalid"));
  };

  const choiceLabel = (id: string) =>
    id.startsWith("visit.") ? value(id.slice("visit.".length)) : value(id);
  const fieldOptions = (): Option[] =>
    FIELD_CHOICES.map((id) => ({ id, label: choiceLabel(id) }));
  const typeOptions: Option[] = VALUE_TYPES.map((id) => ({
    id,
    label: value(id),
  }));
  const pathField = (
    label: string,
    path: string,
    change: (path: string) => void,
  ) => (
    <TextField
      hideLabel
      label={label}
      value={path}
      placeholder={copy("propertyPlaceholder")}
      invalid={propertyPath(path).length < 2}
      onChange={change}
    />
  );
  const fieldPicker = (
    label: string,
    draft: FieldDraft,
    change: (draft: FieldDraft) => void,
  ) => (
    <>
      <Choice
        hideLabel
        label={label}
        value={draft.choice}
        options={fieldOptions()}
        onChange={(choice) => change({ ...draft, choice })}
      />
      {draft.choice === "property" ? (
        <>
          {pathField(copy("groupProperty"), draft.path, (path) =>
            change({ ...draft, path }),
          )}
          <Choice
            hideLabel
            label={copy("valueType")}
            value={draft.valueType}
            options={typeOptions}
            onChange={(valueType) => {
              const type = VALUE_TYPES.find((item) => item === valueType);
              if (type) change({ ...draft, valueType: type });
            }}
          />
        </>
      ) : null}
    </>
  );
  const remove = (label: string, onClick: () => void, disabled = false) => (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      <RiCloseLine />
    </Button>
  );

  const total = rows.measures.length + rows.stats.length;
  const columnOptions: Option[] = [
    ...rows.dims.map((row) => ({
      id: row.id,
      label: choiceLabel(row.field.choice),
    })),
    ...rows.measures.map((row, index) => ({
      id: row.id,
      label: `${copy("metric")} ${index + 1}`,
    })),
    ...rows.stats
      .filter((row) => !isDistribution(row))
      .map((row) => ({ id: row.id, label: value(row.kind) })),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="grid min-w-0 gap-1.5">
        <TextField
          label={copy("eventTargets")}
          value={targets}
          placeholder="custom:purchase"
          onChange={setTargets}
          onBlur={applyTargets}
        />
        <p className="text-xs text-muted-foreground">
          {copy("eventTargetsHint")}
        </p>
      </div>

      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-2 text-xs font-medium">{copy("metrics")}</legend>
        <Growing
          className="grid gap-2"
          empty={!rows.measures.length}
          pull="-mt-2"
        >
          {rows.measures.map((row, index) => (
            <Row
              key={row.id}
              id={row.id}
              className="flex min-w-0 items-center gap-2"
            >
              <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                <Choice
                  hideLabel
                  label={`${copy("metric")} ${index + 1}`}
                  value={row.op}
                  options={MEASURE_OPS.map((id) => ({
                    id,
                    label:
                      id === "distinct" ? value("count_distinct") : value(id),
                  }))}
                  onChange={(op) => {
                    const next = MEASURE_OPS.find((item) => item === op);
                    if (next)
                      commit({
                        ...rows,
                        measures: rows.measures.map((item) =>
                          item.id === row.id ? { ...item, op: next } : item,
                        ),
                      });
                  }}
                />
                {(NUMERIC_OPS as readonly string[]).includes(row.op)
                  ? pathField(
                      `${copy("valueProperty")} ${index + 1}`,
                      row.field.path,
                      (path) =>
                        commit({
                          ...rows,
                          measures: rows.measures.map((item) =>
                            item.id === row.id
                              ? { ...item, field: { ...item.field, path } }
                              : item,
                          ),
                        }),
                    )
                  : null}
                {row.op === "distinct"
                  ? fieldPicker(
                      `${copy("distinctField")} ${index + 1}`,
                      row.field,
                      (field) =>
                        commit({
                          ...rows,
                          measures: rows.measures.map((item) =>
                            item.id === row.id ? { ...item, field } : item,
                          ),
                        }),
                    )
                  : null}
              </div>
              {remove(
                `${copy("remove")} · ${copy("metric")} ${index + 1}`,
                () =>
                  commit({
                    ...rows,
                    measures: rows.measures.filter(
                      (item) => item.id !== row.id,
                    ),
                  }),
                total <= 1,
              )}
            </Row>
          ))}
        </Growing>
        <Reveal
          id={
            distribution
              ? "distribution"
              : total >= MAX_COLUMNS
                ? "full"
                : "open"
          }
        >
          {distribution ? (
            <p className="text-xs text-muted-foreground">
              {copy("distributionNote")}
            </p>
          ) : (
            <div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={total >= MAX_COLUMNS}
                onClick={() =>
                  commit({
                    ...rows,
                    measures: [
                      ...rows.measures,
                      {
                        id: freeId("events", allIds(rows)),
                        op: "event",
                        field: emptyField("property"),
                      },
                    ],
                  })
                }
              >
                <RiAddLine data-icon="inline-start" />
                {copy("addMetric")}
              </Button>
            </div>
          )}
        </Reveal>
      </fieldset>

      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-2 text-xs font-medium">
          {copy("statistics")}
        </legend>
        <Growing className="grid gap-2" empty={!rows.stats.length} pull="-mt-2">
          {rows.stats.map((row, index) => (
            <Row
              key={row.id}
              id={row.id}
              className="flex min-w-0 items-center gap-2"
            >
              {row.raw ? (
                <p className="min-w-0 flex-1 truncate border border-border px-2.5 py-1.5 text-sm">
                  {value(row.raw.operation)} · {row.path}
                </p>
              ) : (
                <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                  <Choice
                    hideLabel
                    label={`${copy("statisticKind")} ${index + 1}`}
                    value={row.kind}
                    options={STAT_KINDS.map((id) => ({
                      id,
                      label: value(id),
                    }))}
                    onChange={(kind) => {
                      const picked: StatRow = { ...row, kind };
                      // A distribution is the whole result: it replaces the
                      // metrics and any other statistic.
                      commit(
                        isDistribution(picked)
                          ? { ...rows, measures: [], stats: [picked] }
                          : {
                              ...rows,
                              stats: rows.stats.map((item) =>
                                item.id === row.id ? picked : item,
                              ),
                            },
                      );
                    }}
                  />
                  {pathField(
                    `${copy("valueProperty")} · ${index + 1}`,
                    row.path,
                    (path) =>
                      commit({
                        ...rows,
                        stats: rows.stats.map((item) =>
                          item.id === row.id ? { ...item, path } : item,
                        ),
                      }),
                  )}
                  {(BINNED as readonly string[]).includes(row.kind) ? (
                    <Choice
                      hideLabel
                      label={copy("bins")}
                      value={String(row.bins)}
                      options={BINS.map((bins) => ({
                        id: String(bins),
                        label: `${bins}`,
                      }))}
                      onChange={(bins) =>
                        commit({
                          ...rows,
                          stats: rows.stats.map((item) =>
                            item.id === row.id
                              ? { ...item, bins: Number(bins) }
                              : item,
                          ),
                        })
                      }
                    />
                  ) : null}
                </div>
              )}
              {remove(
                `${copy("remove")} · ${copy("statistics")} ${index + 1}`,
                () => {
                  const stats = rows.stats.filter((item) => item.id !== row.id);
                  commit({
                    ...rows,
                    stats,
                    // Dropping the only distribution leaves a query with no
                    // result; it starts over from a count.
                    measures:
                      !rows.measures.length && !stats.length
                        ? [
                            {
                              id: freeId("events", allIds(rows)),
                              op: "event",
                              field: emptyField("property"),
                            },
                          ]
                        : rows.measures,
                  });
                },
              )}
            </Row>
          ))}
        </Growing>
        <Reveal
          id={distribution || total >= MAX_COLUMNS ? "closed" : "open"}
          empty={distribution || total >= MAX_COLUMNS}
          pull="-mt-2"
        >
          {distribution || total >= MAX_COLUMNS ? null : (
            <div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  commit({
                    ...rows,
                    stats: [
                      ...rows.stats,
                      {
                        id: freeId("stat", allIds(rows)),
                        kind: "median",
                        path: "",
                        bins: DEFAULT_BINS,
                      },
                    ],
                  })
                }
              >
                <RiAddLine data-icon="inline-start" />
                {copy("addStatistic")}
              </Button>
            </div>
          )}
        </Reveal>
        <Reveal
          id={rows.stats.length ? "rollup" : "no-rollup"}
          empty={!rows.stats.length}
          pull="-mt-2"
        >
          {rows.stats.length ? (
            <Choice
              label={copy("statisticRollup")}
              value={definition.statisticRollup?.operation ?? "none"}
              options={[
                { id: "none", label: copy("none") },
                ...ROLLUPS.map((id) => ({ id, label: value(id) })),
              ]}
              onChange={(operation) => {
                const rollup = ROLLUPS.find((item) => item === operation);
                commit(
                  rows,
                  interval,
                  rollup ? { by: "visitor", operation: rollup } : undefined,
                );
              }}
            />
          ) : null}
        </Reveal>
      </fieldset>

      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-2 text-xs font-medium">
          {copy("groupings")}
        </legend>
        <Reveal
          id={rows.dims.length ? "grouped" : "ungrouped"}
          empty={rows.dims.length > 0}
          pull="-mt-2"
        >
          {rows.dims.length ? null : (
            <p className="text-xs text-muted-foreground">
              {copy("noGrouping")}
            </p>
          )}
        </Reveal>
        <Growing className="grid gap-2" empty={!rows.dims.length} pull="-mt-2">
          {rows.dims.map((row, index) => (
            <Row
              key={row.id}
              id={row.id}
              className="flex min-w-0 items-center gap-2"
            >
              <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                {fieldPicker(
                  `${copy("dimensionField")} ${index + 1}`,
                  row.field,
                  (field) =>
                    commit({
                      ...rows,
                      dims: rows.dims.map((item) =>
                        item.id === row.id ? { ...item, field } : item,
                      ),
                    }),
                )}
                {isTime(row) ? (
                  <Choice
                    hideLabel
                    label={copy("bucket")}
                    value={interval}
                    options={BUCKETS.map((id) => ({ id, label: value(id) }))}
                    onChange={(next) => {
                      const bucket = BUCKETS.find((item) => item === next);
                      if (!bucket) return;
                      setInterval(bucket);
                      commit(rows, bucket);
                    }}
                  />
                ) : null}
              </div>
              {remove(
                `${copy("remove")} · ${copy("dimensionField")} ${index + 1}`,
                () =>
                  commit({
                    ...rows,
                    dims: rows.dims.filter((item) => item.id !== row.id),
                  }),
              )}
            </Row>
          ))}
        </Growing>
        {rows.dims.length < MAX_DIMENSIONS ? (
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const used = rows.dims.map(({ field }) => field.choice);
                const choice =
                  ["key", "occurredAt", "source"].find(
                    (item) => !used.includes(item),
                  ) ?? "property";
                commit({
                  ...rows,
                  dims: [
                    ...rows.dims,
                    {
                      id: freeId(dimBase(choice), allIds(rows)),
                      field: emptyField(choice),
                    },
                  ],
                });
              }}
            >
              <RiAddLine data-icon="inline-start" />
              {copy("addGrouping")}
            </Button>
          </div>
        ) : null}
      </fieldset>

      <Reveal
        id={rows.dims.length && !distribution ? "sortable" : "unsortable"}
        empty={!rows.dims.length || distribution}
        pull="-mt-4"
      >
        {rows.dims.length && !distribution ? (
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <Choice
              label={copy("sortBy")}
              value={definition.sort?.id ?? "auto"}
              options={[
                { id: "auto", label: copy("sortAuto") },
                ...columnOptions,
              ]}
              onChange={(id) => {
                const parsed = dashboardQueryV2Schema.safeParse({
                  ...query,
                  definition: {
                    ...definition,
                    sort:
                      id === "auto"
                        ? undefined
                        : {
                            id,
                            direction: definition.sort?.direction ?? "desc",
                          },
                  },
                });
                if (parsed.success && parsed.data.kind === "explore")
                  onChange(parsed.data);
              }}
            />
            {definition.sort ? (
              <Choice
                label={copy("sortDirection")}
                value={definition.sort.direction}
                options={[
                  { id: "desc", label: copy("descending") },
                  { id: "asc", label: copy("ascending") },
                ]}
                onChange={(direction) => {
                  if (!definition.sort) return;
                  const parsed = dashboardQueryV2Schema.safeParse({
                    ...query,
                    definition: {
                      ...definition,
                      sort: {
                        id: definition.sort.id,
                        direction: direction === "asc" ? "asc" : "desc",
                      },
                    },
                  });
                  if (parsed.success && parsed.data.kind === "explore")
                    onChange(parsed.data);
                }}
              />
            ) : null}
          </div>
        ) : null}
      </Reveal>

      <Reveal id={issue ? "issue" : "fine"} empty={!issue} pull="-mt-4">
        {issue ? (
          <p role="alert" className="text-xs text-destructive">
            {issue}
          </p>
        ) : null}
      </Reveal>
    </div>
  );
}

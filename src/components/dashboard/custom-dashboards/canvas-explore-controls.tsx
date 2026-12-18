import { useState } from "react";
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
  type DashboardQueryV2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
} from "@/lib/edge/analytics/contract/operations/explore";
import type { Locale } from "@/lib/i18n/config";

import { canvasCopy } from "./canvas-editor-copy";

type Explore = Extract<DashboardQueryV2, { kind: "explore" }>;
type EventDefinition = Extract<Explore["definition"], { source: "event" }>;
const timeBuckets = ["minute", "hour", "day", "week", "month"] as const;
const countEntities = ["event", "visit", "session", "visitor"] as const;
const numericMeasures = ["sum", "avg", "min", "max"] as const;
const eventMeasures = [
  ...countEntities,
  ...numericMeasures,
  "count_distinct",
] as const;
const eventVisitFields = [
  "pathname",
  "title",
  "hostname",
  "country",
  "region",
  "city",
  "browser",
  "os",
  "deviceType",
] as const;
const eventDimensions = [
  "none",
  "key",
  "source",
  "occurredAt",
  ...eventVisitFields.map((field) => `visit.${field}`),
  "property",
] as const;
const valueTypes = ["string", "number", "boolean"] as const;
const scalarStatistics = {
  median: { operation: "median" },
  p90: { operation: "percentile", percentile: 0.9 },
  p95: { operation: "percentile", percentile: 0.95 },
  p99: { operation: "percentile", percentile: 0.99 },
  stddev_sample: { operation: "stddev_sample" },
  iqr: { operation: "iqr" },
  range: { operation: "range" },
} as const;
const distributions = ["histogram", "density", "cdf", "box_summary"] as const;
const binnedDistributions = ["histogram", "density", "cdf"] as const;
const statisticChoices = [
  "none",
  ...Object.keys(scalarStatistics),
  ...distributions,
] as const;
const binChoices = ["6", "8", "10", "12", "16", "20", "24", "32"] as const;
/** Reduce each visitor's values first, then the statistic runs across visitors. */
const rollupOperations = ["count", "sum", "avg", "min", "max"] as const;
const rollupChoices = ["none", ...rollupOperations] as const;
const DEFAULT_BINS = 12;

type ValueType = (typeof valueTypes)[number];
type PropertyRef = {
  readonly kind: "property";
  readonly path: string;
  readonly valueType: ValueType;
};

/** "amount" and "/amount" both mean the top-level property. */
function propertyPath(input: string) {
  const path = input.trim();
  if (!path) return "";
  return path.startsWith("/") ? path : `/${path}`;
}
const isOneOf = <T extends string>(
  list: readonly T[],
  value: string,
): value is T => (list as readonly string[]).includes(value);

function Value({
  label,
  value,
  values,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly values: readonly string[];
  readonly onChange: (value: string) => void;
}) {
  return (
    <Label className="grid gap-1.5">
      <span>{label}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {values.map((item) => (
            <SelectItem key={item} value={item}>
              {item}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Label>
  );
}

function Path({
  label,
  value,
  onCommit,
}: {
  readonly label: string;
  readonly value: string;
  readonly onCommit: (path: string) => void;
}) {
  return (
    <Label className="grid gap-1.5">
      <span>{label}</span>
      <Input
        key={value}
        defaultValue={value}
        placeholder="/amount"
        onBlur={(event) => onCommit(propertyPath(event.target.value))}
      />
    </Label>
  );
}

type EventStatistic = NonNullable<EventDefinition["statistics"]>[number];
function statisticChoice(stat: EventStatistic | undefined) {
  if (!stat) return "none";
  if (stat.operation === "percentile")
    return `p${Math.round(stat.percentile * 100)}`;
  return stat.operation;
}

export function CanvasExploreControls({
  query,
  locale,
  onChange,
}: {
  readonly query: Explore;
  readonly locale: Locale;
  readonly onChange: (query: Explore) => void;
}) {
  const [issue, setIssue] = useState<string>();
  const definition = query.definition;
  const copy = (name: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, name);
  const apply = (update: Record<string, unknown>) => {
    const next = dashboardQueryV2Schema.safeParse({
      ...query,
      definition: { ...definition, ...update },
    });
    if (next.success && next.data.kind === "explore") {
      setIssue(undefined);
      onChange(next.data);
    } else if (!next.success) {
      setIssue(
        next.error.issues
          .map((error) => `${error.path.join(".")}: ${error.message}`)
          .join("; "),
      );
    }
  };
  const bucket = definition.interval;
  const applyDimensionField = (
    field: Record<string, unknown> | undefined,
    isTime: boolean,
  ) => {
    const current = definition.dimensions;
    const first = current[0];
    const remaining = current.slice(1);
    const dimensions = field
      ? [{ id: first?.id ?? "group", field }, ...remaining]
      : remaining;
    const requiresTime =
      isTime ||
      dimensions.some(
        ({ field }) =>
          "field" in field &&
          (field.field === "visitedAt" || field.field === "occurredAt"),
      );
    apply({
      dimensions,
      interval: requiresTime ? (bucket ?? "day") : undefined,
      ...(definition.sort &&
      !dimensions.some(({ id }) => id === definition.sort?.id) &&
      definition.sort.id === first?.id
        ? { sort: undefined }
        : {}),
    });
  };
  const applyDimension = (
    field: string,
    kind: "visit" | "event",
    isTime: boolean,
  ) =>
    applyDimensionField(field === "none" ? undefined : { kind, field }, isTime);
  const firstMeasure = definition.measures[0];
  const firstDimension = definition.dimensions[0]?.field;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {definition.source === "visit" ? (
        <>
          {firstMeasure?.operation === "metric" ? (
            <Value
              label={copy("metricField")}
              value={firstMeasure.metric}
              values={VISIT_EXPLORE_METRICS}
              onChange={(metric) =>
                apply({
                  measures: [
                    { ...firstMeasure, metric },
                    ...definition.measures.slice(1),
                  ],
                })
              }
            />
          ) : null}
          {!firstDimension || firstDimension.kind === "visit" ? (
            <Value
              label={copy("dimensionField")}
              value={firstDimension?.field ?? "none"}
              values={["none", ...VISIT_EXPLORE_DIMENSIONS]}
              onChange={(field) =>
                applyDimension(field, "visit", field === "visitedAt")
              }
            />
          ) : null}
        </>
      ) : (
        <EventControls
          definition={definition}
          copy={copy}
          apply={apply}
          applyDimensionField={applyDimensionField}
          onIssue={setIssue}
        />
      )}
      {bucket ? (
        <Value
          label={copy("bucket")}
          value={bucket}
          values={timeBuckets}
          onChange={(interval) => apply({ interval })}
        />
      ) : null}
      {issue ? (
        <p role="alert" className="text-sm text-destructive sm:col-span-2">
          {issue}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Custom events: what to count or aggregate, how to group (event, visit or
 * event property), and an optional statistic or distribution over a numeric
 * property. A distribution replaces the measures, as the dataset requires.
 */
function EventControls({
  definition,
  copy,
  apply,
  applyDimensionField,
  onIssue,
}: {
  readonly definition: EventDefinition;
  readonly copy: (name: Parameters<typeof canvasCopy>[1]) => string;
  readonly apply: (update: Record<string, unknown>) => void;
  readonly applyDimensionField: (
    field: Record<string, unknown> | undefined,
    isTime: boolean,
  ) => void;
  readonly onIssue: (issue: string | undefined) => void;
}) {
  const firstMeasure = definition.measures[0];
  const firstStat = definition.statistics?.[0];
  const firstDimension = definition.dimensions[0]?.field;
  const measureProperty =
    firstMeasure &&
    "field" in firstMeasure &&
    firstMeasure.field.kind === "property"
      ? firstMeasure.field
      : undefined;
  const [valuePath, setValuePath] = useState(
    firstStat?.field.path ?? measureProperty?.path ?? "",
  );
  const [distinctType, setDistinctType] = useState<ValueType>(
    firstMeasure?.operation === "count_distinct" && measureProperty
      ? measureProperty.valueType
      : "string",
  );
  const [pendingMeasure, setPendingMeasure] = useState<string>();
  const [pendingProperty, setPendingProperty] = useState(false);
  const dimensionProperty =
    firstDimension?.kind === "property" ? firstDimension : undefined;
  const [groupType, setGroupType] = useState<ValueType>(
    dimensionProperty?.valueType ?? "string",
  );

  const measureId = firstMeasure?.id ?? "value";
  const measureChoice = !firstMeasure
    ? undefined
    : firstMeasure.operation === "count"
      ? firstMeasure.entity
      : firstMeasure.operation;
  const needsPath = (choice: string) => !isOneOf(countEntities, choice);
  const requirePath = (path: string) => {
    if (path) return true;
    onIssue(copy("valuePathRequired"));
    return false;
  };
  const measureFor = (choice: string, path: string, type: ValueType) => {
    if (isOneOf(countEntities, choice))
      return { id: measureId, operation: "count", entity: choice };
    if (choice === "count_distinct")
      return {
        id: measureId,
        operation: "count_distinct",
        field: {
          kind: "property",
          path,
          valueType: type,
        } satisfies PropertyRef,
      };
    return {
      id: measureId,
      operation: choice,
      field: {
        kind: "property",
        path,
        valueType: "number",
      } satisfies PropertyRef,
    };
  };
  const numeric = (path: string): PropertyRef => ({
    kind: "property",
    path,
    valueType: "number",
  });
  const fallbackMeasures = () =>
    definition.measures.length
      ? definition.measures
      : [{ id: "value", operation: "count", entity: "event" }];
  const statisticFor = (choice: string, path: string) => {
    const id = firstStat?.id ?? "stat";
    const field = numeric(path);
    if (isOneOf(binnedDistributions, choice)) {
      const prior =
        firstStat &&
        isOneOf(binnedDistributions, firstStat.operation) &&
        "bins" in firstStat
          ? firstStat.bins
          : undefined;
      return { id, field, operation: choice, bins: prior ?? DEFAULT_BINS };
    }
    if (choice === "box_summary") return { id, field, operation: choice };
    return {
      id,
      field,
      ...scalarStatistics[choice as keyof typeof scalarStatistics],
    };
  };
  const applyStatistic = (choice: string, path: string) => {
    if (choice === "none") {
      apply({
        statistics: undefined,
        statisticRollup: undefined,
        measures: fallbackMeasures(),
      });
      return;
    }
    if (!requirePath(path)) return;
    const statistic = statisticFor(choice, path);
    if (isOneOf(distributions, choice))
      // A distribution owns its rows: no measures beside it, no measure sort.
      apply({ measures: [], statistics: [statistic], sort: undefined });
    else apply({ measures: fallbackMeasures(), statistics: [statistic] });
  };
  const commitValuePath = (path: string) => {
    setValuePath(path);
    if (!path) return;
    const update: Record<string, unknown> = {};
    if (pendingMeasure) {
      update.measures = [
        measureFor(pendingMeasure, path, distinctType),
        ...definition.measures.slice(1),
      ];
      setPendingMeasure(undefined);
    } else if (measureProperty && measureChoice)
      update.measures = [
        measureFor(measureChoice, path, distinctType),
        ...definition.measures.slice(1),
      ];
    if (firstStat)
      update.statistics = [
        { ...firstStat, field: numeric(path) },
        ...(definition.statistics ?? []).slice(1),
      ];
    if (Object.keys(update).length) apply(update);
  };

  const dimensionChoice = !firstDimension
    ? pendingProperty
      ? "property"
      : "none"
    : firstDimension.kind === "visit"
      ? `visit.${firstDimension.field}`
      : firstDimension.kind === "property"
        ? "property"
        : firstDimension.field;
  const statChoice = statisticChoice(firstStat);
  const binned =
    firstStat?.operation === "histogram" ||
    firstStat?.operation === "density" ||
    firstStat?.operation === "cdf"
      ? firstStat
      : undefined;
  const showValuePath =
    Boolean(firstStat) ||
    Boolean(measureProperty) ||
    Boolean(pendingMeasure && needsPath(pendingMeasure));
  const distinct = (pendingMeasure ?? measureChoice) === "count_distinct";

  return (
    <>
      {measureChoice || pendingMeasure ? (
        <Value
          label={copy("metricField")}
          value={pendingMeasure ?? measureChoice ?? "event"}
          values={eventMeasures}
          onChange={(choice) => {
            if (needsPath(choice) && !valuePath) {
              setPendingMeasure(choice);
              requirePath(valuePath);
              return;
            }
            setPendingMeasure(undefined);
            apply({
              measures: [
                measureFor(choice, valuePath, distinctType),
                ...definition.measures.slice(1),
              ],
            });
          }}
        />
      ) : null}
      {distinct ? (
        <Value
          label={copy("valueType")}
          value={distinctType}
          values={valueTypes}
          onChange={(type) => {
            if (!isOneOf(valueTypes, type)) return;
            setDistinctType(type);
            if (valuePath && !pendingMeasure)
              apply({
                measures: [
                  measureFor("count_distinct", valuePath, type),
                  ...definition.measures.slice(1),
                ],
              });
          }}
        />
      ) : null}
      <Value
        label={copy("statisticField")}
        value={statChoice}
        values={statisticChoices}
        onChange={(choice) => applyStatistic(choice, valuePath)}
      />
      {statChoice !== "none" ? (
        <Value
          label={copy("statisticRollup")}
          value={definition.statisticRollup?.operation ?? "none"}
          values={rollupChoices}
          onChange={(choice) =>
            apply({
              statisticRollup: isOneOf(rollupOperations, choice)
                ? { by: "visitor", operation: choice }
                : undefined,
            })
          }
        />
      ) : null}
      {showValuePath || statChoice !== "none" ? (
        <Path
          label={copy("valueProperty")}
          value={valuePath}
          onCommit={commitValuePath}
        />
      ) : null}
      {binned ? (
        <Value
          label={copy("bins")}
          value={
            "bins" in binned && binned.bins ? String(binned.bins) : "custom"
          }
          values={
            "bins" in binned && binned.bins
              ? binChoices
              : ["custom", ...binChoices]
          }
          onChange={(value) => {
            const bins = Number(value);
            if (!Number.isInteger(bins)) return;
            const { edges: _edges, ...rest } = binned;
            apply({
              statistics: [
                { ...rest, bins },
                ...(definition.statistics ?? []).slice(1),
              ],
            });
          }}
        />
      ) : null}
      {!firstDimension ||
      firstDimension.kind === "event" ||
      firstDimension.kind === "visit" ||
      firstDimension.kind === "property" ? (
        <Value
          label={copy("dimensionField")}
          value={dimensionChoice}
          values={eventDimensions}
          onChange={(choice) => {
            if (choice === "property") {
              setPendingProperty(true);
              return;
            }
            setPendingProperty(false);
            if (choice.startsWith("visit."))
              applyDimensionField(
                { kind: "visit", field: choice.slice("visit.".length) },
                false,
              );
            else
              applyDimensionField(
                choice === "none"
                  ? undefined
                  : { kind: "event", field: choice },
                choice === "occurredAt",
              );
          }}
        />
      ) : null}
      {dimensionChoice === "property" ? (
        <>
          <Path
            label={copy("groupProperty")}
            value={dimensionProperty?.path ?? ""}
            onCommit={(path) => {
              if (!path) return;
              setPendingProperty(false);
              applyDimensionField(
                { kind: "property", path, valueType: groupType },
                false,
              );
            }}
          />
          <Value
            label={copy("valueType")}
            value={groupType}
            values={valueTypes}
            onChange={(type) => {
              if (!isOneOf(valueTypes, type)) return;
              setGroupType(type);
              if (dimensionProperty)
                applyDimensionField(
                  { ...dimensionProperty, valueType: type },
                  false,
                );
            }}
          />
        </>
      ) : null}
      <Label className="grid gap-1.5">
        <span>{copy("target")}</span>
        <Input
          defaultValue={(definition.eventTargets ?? [])
            .filter((target) => typeof target === "string")
            .join(", ")}
          placeholder="custom:event"
          onBlur={(event) => {
            if (
              (definition.eventTargets ?? []).some(
                (target) => typeof target !== "string",
              )
            )
              return;
            const targets = event.target.value
              .split(",")
              .map((target) => target.trim())
              .filter(Boolean);
            apply({ eventTargets: targets.length ? targets : undefined });
          }}
        />
      </Label>
    </>
  );
}

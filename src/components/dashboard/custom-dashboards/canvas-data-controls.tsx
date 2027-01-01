import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { RiAddLine, RiCloseLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import {
  type DashboardQueryV2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  DATA_DEFINITIONS,
  type DataDefinition,
} from "@/lib/custom-dashboards/contract/definitions";
import {
  canvasDomainKind,
  initialCanvasDomain,
} from "@/lib/custom-dashboards/contract/domain-reports";
import {
  PERFORMANCE_STATISTICS,
  performanceStatistic,
} from "@/lib/custom-dashboards/query/domains";
import { fetchFunnels } from "@/lib/dashboard/client/data";
import {
  isEntityTimeField,
  SESSION_EXPLORE_DIMENSIONS,
  SESSION_EXPLORE_METRICS,
  SESSION_EXPLORE_NUMERIC_FIELDS,
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
  VISIT_EXPLORE_NUMERIC_FIELDS,
  VISITOR_EXPLORE_DIMENSIONS,
  VISITOR_EXPLORE_METRICS,
  VISITOR_EXPLORE_NUMERIC_FIELDS,
} from "@/lib/edge/analytics/contract/operations/explore";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { CanvasDomainControls } from "./canvas-domain-controls";
import {
  canvasCopy,
  canvasShapeLabel,
  canvasValueLabel,
  exploreFieldLabel,
} from "./canvas-editor-copy";
import { Growing, Reveal, Row } from "./canvas-editor-motion";
import { EventControls, parseEdges } from "./canvas-event-controls";
import { Choice, TextField } from "./canvas-form-parts";
import { CanvasRetentionEventControls } from "./canvas-retention-controls";
import { siteGoalsQueryOptions } from "./card-data";

export type Explore = Extract<DashboardQueryV2, { kind: "explore" }>;
/** Data whose rows are visits, or are assembled from them. */
type RowDefinition = Exclude<Explore["definition"], { source: "event" }>;
export type DataKind = Explore["definition"]["source"] | "fixed" | "realtime";
export const DATA_KINDS: readonly DataKind[] = [
  "visit",
  "session",
  "visitor",
  "event",
  "fixed",
  "realtime",
];
const TIME_BUCKETS = ["hour", "day", "week", "month"] as const;
const DEFINITION_GROUPS: readonly DataDefinition["category"][] = [
  "traffic",
  "events",
  "goals",
  "funnels",
  "performance",
  "retention",
  "revenue",
  "attribution",
  "path",
];

export const dataKind = (query: DashboardQueryV2): DataKind =>
  query.kind === "explore"
    ? query.definition.source
    : query.kind === "fixed"
      ? "fixed"
      : "realtime";

const AGGREGATES = ["sum", "avg", "min", "max", "count_present"] as const;
const DISTRIBUTIONS = [
  "none",
  "histogram",
  "density",
  "cdf",
  "box_summary",
] as const;
const DISTRIBUTION_BINS = [6, 8, 10, 12, 16, 20, 24, 32];

/** What one row of each kind of data offers to measure and group by. */
const ROW_FIELDS = {
  visit: {
    metrics: VISIT_EXPLORE_METRICS,
    numbers: VISIT_EXPLORE_NUMERIC_FIELDS,
    dimensions: VISIT_EXPLORE_DIMENSIONS,
    grouping: "pathname",
    distribution: "durationDistribution",
  },
  session: {
    metrics: SESSION_EXPLORE_METRICS,
    numbers: SESSION_EXPLORE_NUMERIC_FIELDS,
    dimensions: SESSION_EXPLORE_DIMENSIONS,
    grouping: "entryPage",
    distribution: "sessionDistribution",
  },
  visitor: {
    metrics: VISITOR_EXPLORE_METRICS,
    numbers: VISITOR_EXPLORE_NUMERIC_FIELDS,
    dimensions: VISITOR_EXPLORE_DIMENSIONS,
    grouping: "country",
    distribution: "visitorDistribution",
  },
} as const satisfies Record<
  RowDefinition["source"],
  {
    readonly metrics: readonly string[];
    readonly numbers: readonly string[];
    readonly dimensions: readonly string[];
    readonly grouping: string;
    readonly distribution: Parameters<typeof canvasCopy>[1];
  }
>;
const isTimeField = (field: string) =>
  field === "visitedAt" || isEntityTimeField(field);

type RowStatistic = NonNullable<RowDefinition["statistics"]>[number];
/** The parts of any row definition, before the contract checks how they
 * fit its source. */
interface RowDraft {
  readonly measures: readonly unknown[];
  readonly dimensions: readonly unknown[];
  readonly statistics: readonly unknown[] | undefined;
  readonly sort: RowDefinition["sort"];
  readonly interval: string | undefined;
}

/**
 * How one number is distributed: a histogram, density, cumulative curve or
 * box summary over the grouped rows. A distribution is its query's whole
 * result, so choosing one replaces the metrics.
 */
function RowDistribution({
  definition,
  locale,
  onChange,
}: {
  readonly definition: RowDefinition;
  readonly locale: Locale;
  readonly onChange: (statistic: unknown) => void;
}) {
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const { source } = definition;
  const { numbers, distribution } = ROW_FIELDS[source];
  const current: RowStatistic | undefined = definition.statistics?.[0];
  const operation =
    current && (DISTRIBUTIONS as readonly string[]).includes(current.operation)
      ? current.operation
      : "none";
  const binned =
    current &&
    (current.operation === "histogram" ||
      current.operation === "density" ||
      current.operation === "cdf")
      ? current
      : undefined;
  const [edges, setEdges] = useState(binned?.edges?.join(", ") ?? "");
  const make = ({
    next = operation,
    bins = binned?.bins ?? 12,
    edgeText = edges,
    field = current?.field.field ?? numbers[0],
  }: {
    readonly next?: string;
    readonly bins?: number;
    readonly edgeText?: string;
    readonly field?: string;
  }) => {
    if (next === "none") return undefined;
    const base = {
      id: current?.id ?? (source === "visit" ? "duration" : "distribution"),
      field: { kind: source, field },
      operation: next,
    };
    if (next === "box_summary") return base;
    const values = edgeText.trim() ? parseEdges(edgeText) : null;
    return { ...base, ...(values ? { edges: values } : { bins }) };
  };
  return (
    <fieldset className="grid min-w-0 gap-3 sm:grid-cols-2">
      <legend className="mb-2 text-xs font-medium">{copy(distribution)}</legend>
      <Choice
        label={copy("statisticKind")}
        value={operation}
        options={DISTRIBUTIONS.map((id) => ({
          id,
          label: id === "none" ? copy("none") : canvasValueLabel(id, locale),
        }))}
        onChange={(next) => onChange(make({ next }))}
      />
      {current && operation !== "none" && numbers.length > 1 ? (
        <Choice
          label={copy("distributionField")}
          value={current.field.field}
          options={numbers.map((field) => ({
            id: field,
            label: exploreFieldLabel({ kind: source, field }, locale),
          }))}
          onChange={(field) => {
            // Edges are in the old field's unit.
            setEdges("");
            onChange(make({ field, edgeText: "" }));
          }}
        />
      ) : null}
      {binned && !edges.trim() ? (
        <Choice
          label={copy("bins")}
          value={String(binned.bins ?? 12)}
          options={DISTRIBUTION_BINS.map((bins) => ({
            id: String(bins),
            label: String(bins),
          }))}
          onChange={(bins) => onChange(make({ bins: Number(bins) }))}
        />
      ) : null}
      {binned ? (
        <TextField
          label={copy("binEdges")}
          value={edges}
          placeholder={
            binned.field.field.endsWith("Ms")
              ? "0, 10000, 60000, 300000"
              : "1, 2, 5, 10"
          }
          onChange={(text) => {
            setEdges(text);
            if (!text.trim() || parseEdges(text))
              onChange(make({ edgeText: text }));
          }}
        />
      ) : null}
    </fieldset>
  );
}

/**
 * Visits, whole sessions or whole visitors, explored: up to five metrics side
 * by side, up to three groupings (one of them may be time), and the row order.
 */
function RowControls({
  query,
  locale,
  onChange,
}: {
  readonly query: Explore & { definition: RowDefinition };
  readonly locale: Locale;
  readonly onChange: (query: Explore) => void;
}) {
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const definition = query.definition;
  const { source } = definition;
  const vocabulary = ROW_FIELDS[source];
  const metrics: readonly string[] = vocabulary.metrics;
  const numbers: readonly string[] = vocabulary.numbers;
  const fields: readonly string[] = vocabulary.dimensions;
  const measures: readonly RowDefinition["measures"][number][] =
    definition.measures;
  const dimensions: readonly RowDefinition["dimensions"][number][] =
    definition.dimensions;
  const [issue, setIssue] = useState<string>();
  const apply = (update: Partial<RowDraft>) => {
    const next = {
      measures,
      dimensions,
      statistics: definition.statistics,
      sort: definition.sort,
      interval: definition.interval,
      ...update,
    } as RowDraft & Pick<RowDefinition, "measures" | "dimensions">;
    const ids = [...next.measures, ...next.dimensions].map(({ id }) => id);
    const nextDimensions: readonly RowDefinition["dimensions"][number][] =
      next.dimensions;
    const hasTime = nextDimensions.some(({ field }) =>
      isTimeField(field.field),
    );
    const parsed = dashboardQueryV2Schema.safeParse({
      ...query,
      definition: {
        ...definition,
        ...next,
        sort: next.sort && ids.includes(next.sort.id) ? next.sort : undefined,
        interval: hasTime ? (next.interval ?? "day") : undefined,
      },
    });
    if (parsed.success && parsed.data.kind === "explore") {
      setIssue(undefined);
      onChange(parsed.data);
    } else setIssue(copy("invalid"));
  };
  const freeId = (base: string) => {
    const taken = new Set([...measures, ...dimensions].map(({ id }) => id));
    if (!taken.has(base)) return base;
    for (let n = 2; ; n += 1)
      if (!taken.has(`${base}_${n}`)) return `${base}_${n}`;
  };
  const measureLabel = (measure: RowDefinition["measures"][number]) =>
    measure.operation === "metric"
      ? canvasValueLabel(measure.metric, locale)
      : `${canvasValueLabel(measure.operation, locale)} · ${exploreFieldLabel(
          measure.field,
          locale,
        )}`;
  const metricOptions = [
    ...metrics.map((id) => ({ id, label: canvasValueLabel(id, locale) })),
    ...numbers.flatMap((field) =>
      AGGREGATES.map((operation) => ({
        id: `${operation}:${field}`,
        label: `${canvasValueLabel(operation, locale)} · ${exploreFieldLabel(
          { kind: source, field },
          locale,
        )}`,
      })),
    ),
  ];
  const usedDimensions = dimensions.map(({ field }): string => field.field);
  const columnLabel = (id: string) => {
    const measure = measures.find((item) => item.id === id);
    if (measure) return measureLabel(measure);
    const dimension = dimensions.find((item) => item.id === id);
    return dimension ? exploreFieldLabel(dimension.field, locale) : id;
  };
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {source === "visit" ? null : (
        <p className="text-xs text-muted-foreground">
          {copy(source === "session" ? "sessionRows" : "visitorRows")}
        </p>
      )}
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-2 text-xs font-medium">{copy("metrics")}</legend>
        <Growing className="grid gap-2">
          {measures.map((measure, index) => (
            <Row
              key={measure.id}
              id={measure.id}
              className="flex min-w-0 items-center gap-2"
            >
              <div className="min-w-0 flex-1">
                {measure.operation === "count_distinct" ? (
                  <p className="truncate border border-border px-2.5 py-1.5 text-sm">
                    {measureLabel(measure)}
                  </p>
                ) : (
                  <Choice
                    hideLabel
                    label={`${copy("metric")} ${index + 1}`}
                    value={
                      measure.operation === "metric"
                        ? measure.metric
                        : `${measure.operation}:${measure.field.field}`
                    }
                    options={metricOptions}
                    onChange={(value) => {
                      const [operation, field] = value.split(":");
                      apply({
                        measures: measures.map((item) =>
                          item.id !== measure.id
                            ? item
                            : field
                              ? {
                                  id: item.id,
                                  operation,
                                  field: { kind: source, field },
                                }
                              : {
                                  id: item.id,
                                  operation: "metric",
                                  metric: value,
                                },
                        ),
                      });
                    }}
                  />
                )}
              </div>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={`${copy("remove")} · ${copy("metric")} ${index + 1}`}
                disabled={
                  measures.length <= 1 && !definition.statistics?.length
                }
                onClick={() =>
                  apply({
                    measures: measures.filter((item) => item.id !== measure.id),
                  })
                }
              >
                <RiCloseLine />
              </Button>
            </Row>
          ))}
        </Growing>
        {measures.length < 5 ? (
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const used: readonly string[] = measures.flatMap((item) =>
                  item.operation === "metric" ? [item.metric] : [],
                );
                const metric =
                  metrics.find((item) => !used.includes(item)) ?? metrics[0]!;
                apply({
                  measures: [
                    ...measures,
                    { id: freeId(metric), operation: "metric", metric },
                  ],
                });
              }}
            >
              <RiAddLine data-icon="inline-start" />
              {copy("addMetric")}
            </Button>
          </div>
        ) : null}
      </fieldset>
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-2 text-xs font-medium">
          {copy("groupings")}
        </legend>
        <Reveal
          id={dimensions.length ? "grouped" : "ungrouped"}
          empty={dimensions.length > 0}
          pull="-mt-2"
        >
          {dimensions.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {copy("noGrouping")}
            </p>
          ) : null}
        </Reveal>
        <Growing className="grid gap-2" empty={!dimensions.length} pull="-mt-2">
          {dimensions.map((dimension, index) => (
            <Row
              key={dimension.id}
              id={dimension.id}
              className="flex min-w-0 items-center gap-2"
            >
              <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                <Choice
                  hideLabel
                  label={`${copy("dimensionField")} ${index + 1}`}
                  value={dimension.field.field}
                  options={fields
                    .filter(
                      (field) =>
                        field === dimension.field.field ||
                        !usedDimensions.includes(field),
                    )
                    .map((field) => ({
                      id: field,
                      label: exploreFieldLabel({ kind: source, field }, locale),
                    }))}
                  onChange={(field) =>
                    apply({
                      dimensions: dimensions.map((item) =>
                        item.id === dimension.id
                          ? { ...item, field: { kind: source, field } }
                          : item,
                      ),
                    })
                  }
                />
                {isTimeField(dimension.field.field) ? (
                  <Choice
                    hideLabel
                    label={copy("bucket")}
                    value={definition.interval ?? "day"}
                    options={TIME_BUCKETS.map((id) => ({
                      id,
                      label: canvasValueLabel(id, locale),
                    }))}
                    onChange={(value) => {
                      const interval = TIME_BUCKETS.find(
                        (item) => item === value,
                      );
                      if (interval) apply({ interval });
                    }}
                  />
                ) : null}
              </div>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={`${copy("remove")} · ${copy("dimensionField")} ${index + 1}`}
                onClick={() =>
                  apply({
                    dimensions: dimensions.filter(
                      (item) => item.id !== dimension.id,
                    ),
                  })
                }
              >
                <RiCloseLine />
              </Button>
            </Row>
          ))}
        </Growing>
        {dimensions.length < 3 ? (
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const unused = fields.filter(
                  (item) => !usedDimensions.includes(item),
                );
                const field = unused.includes(vocabulary.grouping)
                  ? vocabulary.grouping
                  : unused[0]!;
                apply({
                  dimensions: [
                    ...dimensions,
                    { id: freeId(field), field: { kind: source, field } },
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
        id={dimensions.length ? "sortable" : "unsortable"}
        empty={!dimensions.length}
        pull="-mt-4"
      >
        {dimensions.length ? (
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <Choice
              label={copy("sortBy")}
              value={definition.sort?.id ?? "auto"}
              options={[
                { id: "auto", label: copy("sortAuto") },
                ...[...measures, ...dimensions].map(({ id }) => ({
                  id,
                  label: columnLabel(id),
                })),
              ]}
              onChange={(id) =>
                apply({
                  sort:
                    id === "auto"
                      ? undefined
                      : { id, direction: definition.sort?.direction ?? "desc" },
                })
              }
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
                  if (definition.sort)
                    apply({
                      sort: {
                        id: definition.sort.id,
                        direction: direction === "asc" ? "asc" : "desc",
                      },
                    });
                }}
              />
            ) : null}
          </div>
        ) : null}
      </Reveal>
      <RowDistribution
        definition={definition}
        locale={locale}
        onChange={(statistic) =>
          apply(
            statistic
              ? // A distribution is the whole result of its query.
                { measures: [], statistics: [statistic], sort: undefined }
              : {
                  statistics: undefined,
                  measures: measures.length
                    ? measures
                    : [
                        {
                          id: freeId(metrics[0]!),
                          operation: "metric",
                          metric: metrics[0],
                        },
                      ],
                },
          )
        }
      />
      {issue ? (
        <p role="alert" className="text-xs text-destructive">
          {issue}
        </p>
      ) : null}
    </div>
  );
}

function FixedControls({
  query,
  messages,
  locale,
  onChange,
}: {
  readonly query: Extract<DashboardQueryV2, { kind: "fixed" }>;
  readonly messages: AppMessages;
  readonly locale: Locale;
  readonly onChange: (query: DashboardQueryV2) => void;
}) {
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const siteId = query.source.type === "site" ? query.source.siteId : undefined;
  const definition = DATA_DEFINITIONS[query.definitionId];
  const params = definition?.params ?? [];
  const goals = useQuery(
    siteGoalsQueryOptions(siteId ?? "", params.includes("goal")),
  );
  const funnels = useQuery({
    queryKey: ["custom-dashboard", "editor-funnels", siteId ?? ""],
    queryFn: ({ signal }) => fetchFunnels(siteId ?? "", { signal }),
    enabled: Boolean(siteId) && params.includes("funnel"),
    staleTime: 60_000,
  });
  const editor = messages.customDashboards.editor;
  const labels: Readonly<Record<string, string | undefined>> =
    messages.customDashboards.definitions;
  const groups = DEFINITION_GROUPS.map((group) => ({
    group,
    items: Object.values(DATA_DEFINITIONS).filter(
      (item) =>
        item.category === group &&
        !item.realtime &&
        item.sources.includes(query.source.type),
    ),
  })).filter(({ items }) => items.length);
  const shapes =
    query.source.type === "team"
      ? (definition?.teamShapes ?? definition?.shapes ?? [])
      : (definition?.shapes ?? []);
  return (
    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
      <Label className="grid min-w-0 content-start gap-1.5">
        <span>{copy("metric")}</span>
        <Select
          value={query.definitionId}
          onValueChange={(value) => {
            const next = DATA_DEFINITIONS[value];
            const shape = next?.shapes.includes(query.shape)
              ? query.shape
              : next?.shapes[0];
            if (!next || !shape) return;
            // Settings the new metric also takes carry over; the rest belong
            // to the metric being left.
            const nextParams = next.params ?? [];
            const keep = <T extends Record<string, unknown>>(
              from: T,
              keys: readonly string[],
            ) =>
              Object.fromEntries(
                Object.entries(from).filter(([key]) => keys.includes(key)),
              );
            const domainKind = canvasDomainKind(next.id);
            const canReuse =
              query.domain?.kind === domainKind &&
              (next.id !== "attribution.revenue" ||
                (query.domain?.kind === "attribution" &&
                  query.domain.conversion.kind === "purchase"));
            onChange({
              ...query,
              definitionId: next.id,
              shape,
              domain: domainKind
                ? canReuse
                  ? query.domain
                  : initialCanvasDomain(domainKind, next.id)
                : undefined,
              semanticParams: keep(query.semanticParams, [
                ...(shape === "category-series" ? ["dimension"] : []),
                ...(nextParams.includes("goal-basis") ? ["basis"] : []),
                ...(nextParams.includes("statistic") ? ["statistic"] : []),
              ]),
              sourceParams: keep(query.sourceParams, [
                ...(nextParams.includes("goal") ? ["goalId"] : []),
                ...(nextParams.includes("funnel") ? ["funnelId"] : []),
              ]),
            });
          }}
        >
          <SelectTrigger aria-label={copy("metric")} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {groups.map(({ group, items }) => (
              <SelectGroup key={group}>
                <SelectLabel>{canvasValueLabel(group, locale)}</SelectLabel>
                {items.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {labels[item.id] ?? item.id}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
      </Label>
      <Choice
        label={copy("shape")}
        value={query.shape}
        options={shapes.map((id) => ({
          id,
          label: canvasShapeLabel(id, locale),
        }))}
        onChange={(next) => {
          const shape = shapes.find((item) => item === next);
          if (shape) onChange({ ...query, shape });
        }}
      />
      {query.domain && siteId ? (
        <CanvasDomainControls
          key={query.domain.kind}
          value={query.domain}
          definitionId={query.definitionId}
          shape={
            query.shape === "time-series" || query.shape === "category-series"
              ? query.shape
              : "scalar"
          }
          siteId={siteId}
          locale={locale}
          onChange={(domain) => onChange({ ...query, domain })}
        />
      ) : null}
      {params.map((param) => {
        if (param !== "goal" && param !== "funnel") return null;
        const key = param === "goal" ? "goalId" : "funnelId";
        const label = param === "goal" ? editor.goal : editor.funnel;
        const current = String(query.sourceParams[key] ?? "");
        const setParam = (value: string) =>
          onChange({
            ...query,
            sourceParams: { ...query.sourceParams, [key]: value },
          });
        // Goals and funnels belong to one site; a team keeps a plain ID.
        if (!siteId)
          return (
            <Label key={key} className="grid min-w-0 content-start gap-1.5">
              <span>{label}</span>
              <Input
                value={current}
                onChange={(event) => setParam(event.target.value)}
              />
            </Label>
          );
        const items = (
          param === "goal"
            ? (goals.data?.data.items ?? [])
            : (funnels.data?.data.items ?? [])
        ).map((item) => ({ id: item.id, label: item.name }));
        return (
          <Choice
            key={key}
            label={label}
            value={current}
            placeholder={
              param === "goal"
                ? editor.goalPlaceholder
                : editor.funnelPlaceholder
            }
            options={
              !current || items.some((item) => item.id === current)
                ? items
                : [{ id: current, label: current }, ...items]
            }
            onChange={setParam}
          />
        );
      })}
      {params.includes("goal-basis") ? (
        <Choice
          label={editor.basis}
          value={
            query.semanticParams.basis === "visitors" ? "visitors" : "sessions"
          }
          options={[
            { id: "sessions", label: editor.basisSessions },
            { id: "visitors", label: editor.basisVisitors },
          ]}
          onChange={(basis) =>
            onChange({
              ...query,
              semanticParams: {
                ...query.semanticParams,
                basis: basis === "visitors" ? "visitors" : "sessions",
              },
            })
          }
        />
      ) : null}
      {params.includes("statistic") ? (
        <Choice
          label={editor.statistic}
          value={performanceStatistic(query.semanticParams.statistic)}
          options={PERFORMANCE_STATISTICS.map((id) => ({
            id,
            label: id.toUpperCase(),
          }))}
          onChange={(statistic) => {
            const next = PERFORMANCE_STATISTICS.find((id) => id === statistic);
            if (next)
              onChange({
                ...query,
                semanticParams: { ...query.semanticParams, statistic: next },
              });
          }}
        />
      ) : null}
      {query.shape === "cohort-matrix" ? (
        <>
          <Choice
            label={editor.granularity}
            value={query.semanticParams.granularity === "day" ? "day" : "week"}
            options={[
              { id: "day", label: editor.granularityDay },
              { id: "week", label: editor.granularityWeek },
            ]}
            onChange={(granularity) =>
              onChange({
                ...query,
                semanticParams: {
                  ...query.semanticParams,
                  granularity: granularity === "day" ? "day" : "week",
                },
              })
            }
          />
          <div className="sm:col-span-2">
            <CanvasRetentionEventControls
              locale={locale}
              value={{
                startEvent:
                  typeof query.semanticParams.startEvent === "string"
                    ? query.semanticParams.startEvent
                    : undefined,
                returnEvent:
                  typeof query.semanticParams.returnEvent === "string"
                    ? query.semanticParams.returnEvent
                    : undefined,
              }}
              onChange={({ startEvent, returnEvent }) => {
                const {
                  startEvent: _start,
                  returnEvent: _return,
                  ...rest
                } = query.semanticParams;
                onChange({
                  ...query,
                  semanticParams: {
                    ...rest,
                    ...(startEvent ? { startEvent } : {}),
                    ...(returnEvent ? { returnEvent } : {}),
                  },
                });
              }}
            />
          </div>
        </>
      ) : null}
      {query.source.type !== "site" ? (
        <p className="text-xs text-muted-foreground sm:col-span-2">
          {editor.teamNotice}
        </p>
      ) : null}
    </div>
  );
}

/**
 * What a query measures, for any kind of data. The card editor and the event
 * analysis editor share it; each wraps it with the settings of its own place
 * (a card's date range and filters, a page's own context).
 */
export function DataControls({
  query,
  messages,
  locale,
  onChange,
}: {
  readonly query: DashboardQueryV2;
  readonly messages: AppMessages;
  readonly locale: Locale;
  readonly onChange: (query: DashboardQueryV2) => void;
}) {
  const kind = dataKind(query);
  return (
    <Reveal id={kind}>
      {query.kind === "explore" && query.definition.source !== "event" ? (
        <RowControls
          query={{ ...query, definition: query.definition }}
          locale={locale}
          onChange={onChange}
        />
      ) : null}
      {query.kind === "explore" && query.definition.source === "event" ? (
        <EventControls
          query={{ ...query, definition: query.definition }}
          locale={locale}
          onChange={onChange}
        />
      ) : null}
      {query.kind === "fixed" ? (
        <FixedControls
          query={query}
          messages={messages}
          locale={locale}
          onChange={onChange}
        />
      ) : null}
      {query.kind === "realtime" ? (
        <p className="text-xs text-muted-foreground">
          {messages.customDashboards.editor.realtimeNotice}
        </p>
      ) : null}
    </Reveal>
  );
}

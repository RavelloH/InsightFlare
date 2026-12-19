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
  PERFORMANCE_STATISTICS,
  performanceStatistic,
} from "@/lib/custom-dashboards/query/domains";
import { fetchFunnels } from "@/lib/dashboard/client/data";
import {
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
} from "@/lib/edge/analytics/contract/operations/explore";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import {
  canvasCopy,
  canvasShapeLabel,
  canvasValueLabel,
} from "./canvas-editor-copy";
import { Growing, Reveal, Row } from "./canvas-editor-motion";
import { EventControls, parseEdges } from "./canvas-event-controls";
import { Choice, TextField } from "./canvas-form-parts";
import { CanvasRetentionEventControls } from "./canvas-retention-controls";
import { siteGoalsQueryOptions } from "./card-data";

export type Explore = Extract<DashboardQueryV2, { kind: "explore" }>;
type VisitDefinition = Extract<Explore["definition"], { source: "visit" }>;
export type DataKind = "visit" | "event" | "fixed" | "realtime";
export const DATA_KINDS: readonly DataKind[] = [
  "visit",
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
];

export const dataKind = (query: DashboardQueryV2): DataKind =>
  query.kind === "explore"
    ? query.definition.source
    : query.kind === "fixed"
      ? "fixed"
      : "realtime";

const DURATION_AGGREGATES = ["sum", "avg", "min", "max"] as const;
const DURATION_DISTRIBUTIONS = [
  "none",
  "histogram",
  "density",
  "cdf",
  "box_summary",
] as const;
const DISTRIBUTION_BINS = [6, 8, 10, 12, 16, 20, 24, 32];
type VisitStatistic = NonNullable<VisitDefinition["statistics"]>[number];

/**
 * How visit duration is distributed: a histogram, density, cumulative curve
 * or box summary over the grouped visits. A distribution is its query's
 * whole result, so choosing one replaces the metrics.
 */
function DurationDistribution({
  definition,
  locale,
  onChange,
}: {
  readonly definition: VisitDefinition;
  readonly locale: Locale;
  readonly onChange: (statistic: VisitStatistic | undefined) => void;
}) {
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const current = definition.statistics?.[0];
  const operation =
    current &&
    (DURATION_DISTRIBUTIONS as readonly string[]).includes(current.operation)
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
  const make = (
    next: string,
    bins = binned?.bins ?? 12,
    edgeText = edges,
  ): VisitStatistic | undefined => {
    if (next === "none") return undefined;
    const field = { kind: "visit", field: "durationMs" } as const;
    if (next === "box_summary")
      return { id: current?.id ?? "duration", field, operation: "box_summary" };
    const values = edgeText.trim() ? parseEdges(edgeText) : null;
    return {
      id: current?.id ?? "duration",
      field,
      operation: next as "histogram" | "density" | "cdf",
      ...(values ? { edges: values } : { bins }),
    };
  };
  return (
    <fieldset className="grid min-w-0 gap-3 sm:grid-cols-2">
      <legend className="mb-2 text-xs font-medium">
        {copy("durationDistribution")}
      </legend>
      <Choice
        label={copy("statisticKind")}
        value={operation}
        options={DURATION_DISTRIBUTIONS.map((id) => ({
          id,
          label: id === "none" ? copy("none") : canvasValueLabel(id, locale),
        }))}
        onChange={(next) => onChange(make(next))}
      />
      {binned && !edges.trim() ? (
        <Choice
          label={copy("bins")}
          value={String(binned.bins ?? 12)}
          options={DISTRIBUTION_BINS.map((bins) => ({
            id: String(bins),
            label: String(bins),
          }))}
          onChange={(bins) => onChange(make(operation, Number(bins)))}
        />
      ) : null}
      {binned ? (
        <TextField
          label={copy("binEdges")}
          value={edges}
          placeholder="0, 10000, 60000, 300000"
          onChange={(text) => {
            setEdges(text);
            if (!text.trim() || parseEdges(text)) {
              const next = make(operation, binned.bins ?? 12, text);
              if (next) onChange(next);
            }
          }}
        />
      ) : null}
    </fieldset>
  );
}

/**
 * Site visits, explored: up to five metrics side by side, up to three
 * groupings (one of them may be time), and the row order.
 */
function VisitControls({
  query,
  locale,
  onChange,
}: {
  readonly query: Explore & { definition: VisitDefinition };
  readonly locale: Locale;
  readonly onChange: (query: Explore) => void;
}) {
  const copy = (key: Parameters<typeof canvasCopy>[1]) =>
    canvasCopy(locale, key);
  const definition = query.definition;
  const [issue, setIssue] = useState<string>();
  const apply = (update: Partial<VisitDefinition>) => {
    const next = { ...definition, ...update };
    const ids = [...next.measures, ...next.dimensions].map(({ id }) => id);
    if (next.sort && !ids.includes(next.sort.id)) next.sort = undefined;
    const hasTime = next.dimensions.some(
      ({ field }) => field.field === "visitedAt",
    );
    next.interval = hasTime ? (next.interval ?? "day") : undefined;
    const parsed = dashboardQueryV2Schema.safeParse({
      ...query,
      definition: next,
    });
    if (parsed.success && parsed.data.kind === "explore") {
      setIssue(undefined);
      onChange(parsed.data);
    } else setIssue(copy("invalid"));
  };
  const freeId = (base: string) => {
    const taken = new Set(
      [...definition.measures, ...definition.dimensions].map(({ id }) => id),
    );
    if (!taken.has(base)) return base;
    for (let n = 2; ; n += 1)
      if (!taken.has(`${base}_${n}`)) return `${base}_${n}`;
  };
  const metricOptions = VISIT_EXPLORE_METRICS.map((id) => ({
    id,
    label: canvasValueLabel(id, locale),
  }));
  const usedDimensions = definition.dimensions.map(({ field }) => field.field);
  const columnLabel = (id: string) => {
    const measure = definition.measures.find((item) => item.id === id);
    if (measure?.operation === "metric")
      return canvasValueLabel(measure.metric, locale);
    const dimension = definition.dimensions.find((item) => item.id === id);
    return dimension ? canvasValueLabel(dimension.field.field, locale) : id;
  };
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-2 text-xs font-medium">{copy("metrics")}</legend>
        <Growing className="grid gap-2">
          {definition.measures.map((measure, index) => (
            <Row
              key={measure.id}
              id={measure.id}
              className="flex min-w-0 items-center gap-2"
            >
              <div className="min-w-0 flex-1">
                {measure.operation === "metric" ? (
                  <Choice
                    hideLabel
                    label={`${copy("metric")} ${index + 1}`}
                    value={measure.metric}
                    options={metricOptions}
                    onChange={(value) => {
                      const metric = VISIT_EXPLORE_METRICS.find(
                        (item) => item === value,
                      );
                      if (metric)
                        apply({
                          measures: definition.measures.map((item) =>
                            item.id === measure.id
                              ? { ...measure, metric }
                              : item,
                          ),
                        });
                    }}
                  />
                ) : measure.operation === "count_distinct" ? (
                  <p className="truncate border border-border px-2.5 py-1.5 text-sm">
                    {canvasValueLabel(measure.operation, locale)} ·{" "}
                    {canvasValueLabel(measure.field.field, locale)}
                  </p>
                ) : (
                  // Visit duration, aggregated: which aggregate is editable.
                  <Choice
                    hideLabel
                    label={`${copy("metric")} ${index + 1}`}
                    value={measure.operation}
                    options={DURATION_AGGREGATES.map((id) => ({
                      id,
                      label: `${canvasValueLabel(id, locale)} · ${canvasValueLabel(
                        measure.field.field,
                        locale,
                      )}`,
                    }))}
                    onChange={(value) => {
                      const operation = DURATION_AGGREGATES.find(
                        (item) => item === value,
                      );
                      if (operation)
                        apply({
                          measures: definition.measures.map((item) =>
                            item.id === measure.id
                              ? { ...measure, operation }
                              : item,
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
                  definition.measures.length <= 1 &&
                  !definition.statistics?.length
                }
                onClick={() =>
                  apply({
                    measures: definition.measures.filter(
                      (item) => item.id !== measure.id,
                    ),
                  })
                }
              >
                <RiCloseLine />
              </Button>
            </Row>
          ))}
        </Growing>
        {definition.measures.length < 5 ? (
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const used = new Set(
                  definition.measures.flatMap((item) =>
                    item.operation === "metric" ? [item.metric] : [],
                  ),
                );
                const metric =
                  VISIT_EXPLORE_METRICS.find((item) => !used.has(item)) ??
                  "views";
                apply({
                  measures: [
                    ...definition.measures,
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
          id={definition.dimensions.length ? "grouped" : "ungrouped"}
          empty={definition.dimensions.length > 0}
          pull="-mt-2"
        >
          {definition.dimensions.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {copy("noGrouping")}
            </p>
          ) : null}
        </Reveal>
        <Growing
          className="grid gap-2"
          empty={!definition.dimensions.length}
          pull="-mt-2"
        >
          {definition.dimensions.map((dimension, index) => (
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
                  options={VISIT_EXPLORE_DIMENSIONS.filter(
                    (field) =>
                      field === dimension.field.field ||
                      !usedDimensions.includes(field),
                  ).map((id) => ({ id, label: canvasValueLabel(id, locale) }))}
                  onChange={(value) => {
                    const field = VISIT_EXPLORE_DIMENSIONS.find(
                      (item) => item === value,
                    );
                    if (field)
                      apply({
                        dimensions: definition.dimensions.map((item) =>
                          item.id === dimension.id
                            ? { ...item, field: { kind: "visit", field } }
                            : item,
                        ),
                      });
                  }}
                />
                {dimension.field.field === "visitedAt" ? (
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
                    dimensions: definition.dimensions.filter(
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
        {definition.dimensions.length < 3 ? (
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const field =
                  VISIT_EXPLORE_DIMENSIONS.find(
                    (item) => !usedDimensions.includes(item),
                  ) ?? "pathname";
                apply({
                  dimensions: [
                    ...definition.dimensions,
                    { id: freeId(field), field: { kind: "visit", field } },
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
        id={definition.dimensions.length ? "sortable" : "unsortable"}
        empty={!definition.dimensions.length}
        pull="-mt-4"
      >
        {definition.dimensions.length ? (
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <Choice
              label={copy("sortBy")}
              value={definition.sort?.id ?? "auto"}
              options={[
                { id: "auto", label: copy("sortAuto") },
                ...[...definition.measures, ...definition.dimensions].map(
                  ({ id }) => ({ id, label: columnLabel(id) }),
                ),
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
      <DurationDistribution
        definition={definition}
        locale={locale}
        onChange={(statistic) =>
          apply(
            statistic
              ? // A distribution is the whole result of its query.
                { measures: [], statistics: [statistic], sort: undefined }
              : {
                  statistics: undefined,
                  measures: definition.measures.length
                    ? definition.measures
                    : [
                        {
                          id: freeId("views"),
                          operation: "metric",
                          metric: "views",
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
      <Label className="grid min-w-0 gap-1.5">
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
            onChange({
              ...query,
              definitionId: next.id,
              shape,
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
            <Label key={key} className="grid min-w-0 gap-1.5">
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
      {query.kind === "explore" && query.definition.source === "visit" ? (
        <VisitControls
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

import { z } from "zod";

import { OBSERVED_FIXED_BAND_RECIPES } from "@/lib/analytics/calculation";
import {
  canAppendCanvasInputs,
  canvasTransformSchema,
} from "@/lib/analytics/canvas-transforms-schema";
import {
  type ColumnRef,
  columnRefSchema,
  PAGE_EVENT_CONVERSION_FIELDS,
} from "@/lib/analytics/dataset";
import {
  type CalculatedParams,
  calculatedParamsSchema,
  type OperandKey,
  parseFormula,
} from "@/lib/custom-dashboards/calc/formula";
import { METRIC_THRESHOLDS } from "@/lib/dashboard/web-vitals-thresholds";
import { eventTargetFromKey } from "@/lib/edge/analytics/contract/event-identity";
import { EventTargetInputSchema } from "@/lib/edge/analytics/contract/operations/events";
import {
  ExploreEventParamsSchema,
  ExploreSessionParamsSchema,
  ExploreVisitorParamsSchema,
  ExploreVisitParamsSchema,
  isTargetedEventCount,
  isTargetedEventHourly,
  SCOPED_EVENT_HOUR,
  scopedVisitDistinctSemanticType,
} from "@/lib/edge/analytics/contract/operations/explore";

import {
  type Binding,
  bindingContextSchema,
  DASHBOARD_LIMITS,
  type DashboardCard,
  type DashboardConfig,
  dashboardConfigSchema,
  dashboardDefaultsSchema,
  dashboardLayoutSchema,
  DATA_SHAPES,
  type DataSource,
  dataSourceSchema,
  parseDashboardConfig,
} from "./config";
import { dataDefinition, definitionsForShape } from "./definitions";
import {
  getCanvasPreset,
  mapLegacyPreset,
  type PresetId,
  visualizationV2Schema,
} from "./visualization-v2";
import { VISUALIZATIONS } from "./visualizations";

export const DASHBOARD_CONFIG_VERSION_V2 = 2 as const;
// Internal storage discriminator; not a public API/MCP config version.
export const PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION = 3 as const;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const definitionId = z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/);
const fieldValue = z.union([
  z.string().max(2_000),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
const knownSemanticParams = z.strictObject({
  dimension: z.string().max(2_000).optional(),
  basis: z.string().max(2_000).optional(),
  statistic: z.string().max(2_000).optional(),
  granularity: z.string().max(2_000).optional(),
  /** Retention cohort events, as `custom:<name>` / `system:<name>` keys. */
  startEvent: z.string().max(2_000).optional(),
  returnEvent: z.string().max(2_000).optional(),
});
const knownSourceParams = z.strictObject({
  goalId: fieldValue.optional(),
  funnelId: fieldValue.optional(),
});

const queryContextSchema = bindingContextSchema.extend({
  /**
   * `inherit` follows the dashboard; `off` reads no comparison of its own
   * but still takes the header's Compare; `never` ignores both; `previous`
   * always compares with the previous period.
   */
  comparison: z.enum(["inherit", "off", "never", "previous"]).optional(),
  operandFilterDsl: bindingContextSchema.shape.filterDsl.unwrap().optional(),
});
const commonQuery = {
  id,
  label: z.string().max(DASHBOARD_LIMITS.labelLength).optional(),
  source: dataSourceSchema,
  context: queryContextSchema,
};
const fixedParams = {
  sourceParams: knownSourceParams.default({}),
  semanticParams: knownSemanticParams.default({}),
};
const fixedQuery = z.strictObject({
  ...commonQuery,
  kind: z.literal("fixed"),
  definitionId,
  shape: z.enum(DATA_SHAPES),
  ...fixedParams,
});
const realtimeQuery = z.strictObject({
  ...commonQuery,
  kind: z.literal("realtime"),
  definitionId: z.literal("realtime.active-visitors"),
  shape: z.literal("scalar"),
  ...fixedParams,
});
const {
  page: _visitPage,
  comparison: _visitCompare,
  ...visitFields
} = ExploreVisitParamsSchema.shape;
const {
  page: _eventPage,
  comparison: _eventCompare,
  ...eventFields
} = ExploreEventParamsSchema.shape;
const {
  page: _sessionPage,
  comparison: _sessionCompare,
  ...sessionFields
} = ExploreSessionParamsSchema.shape;
const {
  page: _visitorPage,
  comparison: _visitorCompare,
  ...visitorFields
} = ExploreVisitorParamsSchema.shape;
const visitExploreDefinition = z.strictObject(visitFields);
const eventExploreDefinition = z.strictObject(eventFields);
const exploreDefinition = z.discriminatedUnion("source", [
  visitExploreDefinition,
  eventExploreDefinition,
  z.strictObject(sessionFields),
  z.strictObject(visitorFields),
]);
const EXPLORE_PARAMS = {
  visit: ExploreVisitParamsSchema,
  event: ExploreEventParamsSchema,
  session: ExploreSessionParamsSchema,
  visitor: ExploreVisitorParamsSchema,
} as const;

function validateExploreDefinition(
  value: z.output<typeof exploreDefinition>,
  ctx: z.core.$RefinementCtx,
) {
  const validated = EXPLORE_PARAMS[value.source].safeParse(value);
  if (!validated.success)
    for (const issue of validated.error.issues)
      ctx.addIssue({
        code: "custom",
        path: issue.path,
        message: issue.message,
      });
}

const exploreDefinitionSchema = exploreDefinition.superRefine(
  validateExploreDefinition,
);
const exploreQuery = z.strictObject({
  ...commonQuery,
  kind: z.literal("explore"),
  definition: exploreDefinitionSchema,
});

export const dashboardQueryV2Schema = z.discriminatedUnion("kind", [
  fixedQuery,
  exploreQuery,
  realtimeQuery,
]);
export type DashboardQueryV2 = z.output<typeof dashboardQueryV2Schema>;
export type DashboardQueryContextV2 = z.output<typeof queryContextSchema>;

const [, teamSource, siteSetSource] = dataSourceSchema.options;
const privateScopedVisitExploreQuery = z.strictObject({
  ...exploreQuery.shape,
  source: z.discriminatedUnion("type", [teamSource, siteSetSource]),
  definition: visitExploreDefinition.superRefine((value, ctx) => {
    validateExploreDefinition(value, ctx);
    // Expand only to exact, direct identity scalars. Existing Visit views
    // retain their prior group/time shapes; identity counts are not sums
    // across rows, time buckets or arbitrary partitions.
    for (const [index, measure] of value.measures.entries()) {
      if (measure.operation === "metric" && measure.metric === "views")
        continue;
      if (
        measure.operation === "metric" &&
        scopedVisitDistinctSemanticType(measure.metric) &&
        value.measures.length === 1 &&
        !value.dimensions.length &&
        !value.interval &&
        !value.sort
      )
        continue;
      ctx.addIssue({
        code: "custom",
        path: ["measures", index],
        message:
          "Scoped Visit supports views or a single site-local distinct sessions or visitors metric.",
      });
    }
    if (value.statistics?.length)
      ctx.addIssue({
        code: "custom",
        path: ["statistics"],
        message: "Cross-project Visit previews do not support statistics.",
      });
  }),
});

export const privateCanvasEventKey = z
  .string()
  .max(255)
  .refine(
    (key) => EventTargetInputSchema.safeParse(eventTargetFromKey(key)).success,
    {
      message:
        "Use an explicit custom:<name> or registered system:<name> event key.",
    },
  );
const privateScopedEventExploreQuery = z.strictObject({
  ...exploreQuery.shape,
  scopedCapability: z
    .enum(["event.count_by_site", "event.count_by_hour"])
    .optional(),
  source: privateScopedVisitExploreQuery.shape.source,
  definition: eventExploreDefinition.superRefine((value, ctx) => {
    validateExploreDefinition(value, ctx);
    if (!isTargetedEventCount(value) && !isTargetedEventHourly(value))
      ctx.addIssue({
        code: "custom",
        message:
          "Scoped Event requires a targeted event-grain count without statistics; only the named hourly series may use an occurrence-hour dimension.",
      });
  }),
});

export const PRIVATE_CANVAS_OBSERVED_CAPABILITIES = [
  "session.observed_views_histogram",
  "visitor.observed_sessions_histogram",
] as const;
export type PrivateCanvasObservedCapability =
  (typeof PRIVATE_CANVAS_OBSERVED_CAPABILITIES)[number];

const [sessionBandCapability, visitorBandCapability] =
  PRIVATE_CANVAS_OBSERVED_CAPABILITIES;
const privateObservedDefinition = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("session"),
    capability: z.literal(sessionBandCapability),
  }),
  z.strictObject({
    source: z.literal("visitor"),
    capability: z.literal(visitorBandCapability),
  }),
]);

// No arbitrary Explore dimensions, paging or server-only knobs are part of
// this closed product query. Use ordinary sources and context defaults.
const privateObservedQuery = z.strictObject({
  ...commonQuery,
  kind: z.literal("explore"),
  definition: privateObservedDefinition,
  context: queryContextSchema.superRefine((context, ctx) => {
    if (
      context.filterMode !== "independent" ||
      context.filterDsl !== "" ||
      context.operandFilterDsl !== undefined ||
      context.scopePreference !== "auto" ||
      context.range !== undefined ||
      context.comparison !== "never"
    )
      ctx.addIssue({
        code: "custom",
        message:
          "This observed query requires an independent, unfiltered current window.",
      });
  }),
});
const privatePageEventConversionQuery = privateObservedQuery.extend({
  definition: z.strictObject({
    source: z.literal("visitor"),
    capability: z.literal("visitor.page_event_conversion"),
    eventKey: privateCanvasEventKey,
  }),
});
export type PrivateCanvasConversionQuery = z.output<
  typeof privatePageEventConversionQuery
>;

export type PrivateCanvasObservedQuery = z.output<typeof privateObservedQuery>;

export const CANVAS_CONFIG_LIMITS = {
  queriesPerCard: 32,
  transformsPerCard: 16,
  /** Distinct provider reads one card's data request may run. */
  readsPerCard: 8,
} as const;
const canvasCardShape = {
  id,
  title: z.string().max(DASHBOARD_LIMITS.titleLength).default(""),
  description: z.string().max(DASHBOARD_LIMITS.descriptionLength).default(""),
  queries: z
    .array(dashboardQueryV2Schema)
    .max(CANVAS_CONFIG_LIMITS.queriesPerCard),
  transforms: z
    .array(canvasTransformSchema)
    .max(CANVAS_CONFIG_LIMITS.transformsPerCard),
  visualization: visualizationV2Schema,
};

function validateCanvasCardGraph(
  card: {
    readonly queries: readonly { readonly id: string }[];
    readonly transforms: readonly z.output<typeof canvasTransformSchema>[];
    readonly visualization: z.output<typeof visualizationV2Schema>;
  },
  ctx: z.core.$RefinementCtx,
) {
  const ids = new Map<string, number>();
  card.queries.forEach((query, ix) => {
    if (ids.has(query.id))
      ctx.addIssue({
        code: "custom",
        path: ["queries", ix, "id"],
        message: "Duplicate dataset ID",
      });
    ids.set(query.id, 0);
  });
  card.transforms.forEach((transform, ix) => {
    if (ids.has(transform.id))
      ctx.addIssue({
        code: "custom",
        path: ["transforms", ix, "id"],
        message: "Duplicate dataset ID",
      });
    let depth = 1;
    for (const input of transform.inputs) {
      const previous = ids.get(input);
      if (previous === undefined)
        ctx.addIssue({
          code: "custom",
          path: ["transforms", ix, "inputs"],
          message: "Unknown or forward dataset reference",
        });
      else depth = Math.max(depth, previous + 1);
    }
    if (transform.kind === "union") {
      const roots = card.queries.map((query) => query.id);
      const previous = card.transforms.slice(0, ix);
      if (!canAppendCanvasInputs(transform, roots, previous))
        ctx.addIssue({
          code: "custom",
          path: ["transforms", ix, "inputs"],
          message:
            "Append requires two row-preserving branches of a single query",
        });
    }
    if (
      transform.kind === "gapFill" &&
      !card.queries.some(({ id }) => id === transform.inputs[0])
    )
      ctx.addIssue({
        code: "custom",
        path: ["transforms", ix, "inputs"],
        message: "Periods can only be filled in directly after their query",
      });
    if (depth > 8)
      ctx.addIssue({
        code: "custom",
        path: ["transforms", ix],
        message: "Dataset dependency depth exceeds 8",
      });
    ids.set(transform.id, depth);
  });
  const checkRef = (datasetId: string, path: (string | number)[]) => {
    if (!ids.has(datasetId))
      ctx.addIssue({
        code: "custom",
        path: ["visualization", ...path],
        message: "Unknown dataset reference",
      });
  };
  const visual = card.visualization;
  for (const [ix, override] of visual.overrides.entries())
    checkRef(override.ref.datasetId, ["overrides", ix, "ref"]);
  if (visual.mode === "preset") {
    for (const [role, refs] of Object.entries(visual.bindings))
      for (const [ix, ref] of refs.entries())
        checkRef(ref.datasetId, ["bindings", role, ix]);
  } else {
    for (const [ix, layer] of visual.layers.entries())
      for (const [channel, ref] of Object.entries(layer.channels))
        if (ref) checkRef(ref.datasetId, ["layers", ix, "channels", channel]);
    if (visual.composition.kind === "facet")
      checkRef(visual.composition.by.datasetId, ["composition", "by"]);
    if (visual.specialized)
      checkRef(visual.specialized.datasetId, ["specialized", "datasetId"]);
  }
}

export const dashboardCardV2Schema = z
  .strictObject(canvasCardShape)
  .superRefine((card, ctx) => {
    validateCanvasCardGraph(card, ctx);
    if (
      card.transforms.some(
        (t) =>
          t.kind === "fillTimeGaps" ||
          t.kind === "resampleTime" ||
          t.kind === "runningHourlyMean" ||
          t.kind === "compareStoredPeriods",
      )
    )
      ctx.addIssue({
        code: "custom",
        path: ["transforms"],
        message: "Covered time grids require an authenticated private card.",
      });
  });

/** Private storage names each cross-site capability explicitly. A wider
 * cross-site Explore belongs to an ordinary dashboard. */
const siteOnlyExploreQuerySchema = dashboardQueryV2Schema.refine(
  (query) => query.kind !== "explore" || query.source.type === "site",
  {
    path: ["source"],
    message: "Use an ordinary dashboard for a general cross-site Explore.",
  },
);
export const privateCanvasQuerySchema = z.union([
  siteOnlyExploreQuerySchema,
  privateScopedVisitExploreQuery,
  privateScopedEventExploreQuery,
  privateObservedQuery,
  privatePageEventConversionQuery,
]);
export type PrivateCanvasQuery = z.output<typeof privateCanvasQuerySchema>;

export function isPrivateCanvasObservedQuery(
  query: PrivateCanvasQuery,
): query is PrivateCanvasObservedQuery {
  return (
    query.kind === "explore" &&
    "capability" in query.definition &&
    query.definition.capability !== "visitor.page_event_conversion"
  );
}

export function isPrivateCanvasConversionQuery(
  query: PrivateCanvasQuery,
): query is PrivateCanvasConversionQuery {
  return (
    query.kind === "explore" &&
    "capability" in query.definition &&
    query.definition.capability === "visitor.page_event_conversion"
  );
}

/** One report row, with the denominator and its numerator always visible. */
export function privateCanvasPageEventConversion(card: {
  readonly queries: readonly PrivateCanvasQuery[];
  readonly transforms: readonly unknown[];
  readonly visualization: z.output<typeof visualizationV2Schema>;
}): PrivateCanvasConversionQuery | null {
  const [q] = card.queries,
    visual = card.visualization;
  if (
    !q ||
    !isPrivateCanvasConversionQuery(q) ||
    card.queries.length !== 1 ||
    card.transforms.length ||
    visual.mode !== "preset" ||
    visual.presetId !== "table" ||
    visual.overrides.length ||
    Object.keys(visual.bindings).length !== 1
  )
    return null;
  const refs = visual.bindings.measures;
  return refs?.length === PAGE_EVENT_CONVERSION_FIELDS.length &&
    PAGE_EVENT_CONVERSION_FIELDS.every(
      (id, i) => refs[i]?.datasetId === q.id && refs[i]?.fieldId === id,
    )
    ? q
    : null;
}

/** Direct fixed-band result, not an editable generic Visit/Event definition. */
export function privateCanvasObservedHistogram(card: {
  readonly queries: readonly PrivateCanvasQuery[];
  readonly transforms: readonly unknown[];
  readonly visualization: z.output<typeof visualizationV2Schema>;
}): PrivateCanvasObservedQuery | null {
  const [query] = card.queries;
  const visual = card.visualization;
  if (
    card.queries.length !== 1 ||
    !query ||
    !isPrivateCanvasObservedQuery(query) ||
    card.transforms.length ||
    visual.mode !== "preset" ||
    (visual.presetId !== "table" && visual.presetId !== "category-bar")
  )
    return null;
  const field = OBSERVED_FIXED_BAND_RECIPES[query.definition.source].fieldId;
  const isTable = visual.presetId === "table";
  const bound = (role: string, fieldId: string) => {
    const refs = visual.bindings[role];
    return (
      refs?.length === 1 &&
      refs[0]?.datasetId === query.id &&
      refs[0].fieldId === fieldId
    );
  };
  return Object.keys(visual.bindings).length === 2 &&
    bound(isTable ? "dimensions" : "category", "band") &&
    bound(isTable ? "measures" : "value", field) &&
    visual.overrides.every(
      ({ ref }) =>
        ref.datasetId === query.id &&
        (ref.fieldId === "band" || ref.fieldId === field),
    )
    ? query
    : null;
}

/** The ordinary QuerySpec, not a second provider or a serialized proof. */
export function isPrivateStoredHourQuery(
  query: PrivateCanvasQuery | undefined,
) {
  if (query?.kind !== "explore" || query.definition.source !== "visit")
    return false;
  const { dimensions, measures, interval, statistics, sort } = query.definition;
  const d = dimensions[0],
    m = measures[0],
    c = query.context;
  return (
    c.filterMode === "independent" &&
    !c.filterDsl &&
    c.operandFilterDsl === undefined &&
    c.scopePreference === "auto" &&
    !c.range &&
    c.comparison === "never" &&
    dimensions.length === 1 &&
    d?.id === "bucketStart" &&
    d.field.field === "visitedAt" &&
    measures.length === 1 &&
    m?.id === "views" &&
    m.operation === "metric" &&
    m.metric === "views" &&
    interval === "hour" &&
    !statistics?.length &&
    !sort
  );
}
export function isPrivateStoredPeriodQuery(q: PrivateCanvasQuery | undefined) {
  if (
    q?.kind !== "explore" ||
    q.definition.source !== "visit" ||
    q.source.type === "site"
  )
    return false;
  const c = q.context,
    d = q.definition,
    m = d.measures[0];
  return (
    c.filterMode === "inherit" &&
    c.comparison === "off" &&
    !c.range &&
    !c.filterDsl &&
    !c.operandFilterDsl &&
    c.scopePreference === "auto" &&
    !d.dimensions.length &&
    !d.interval &&
    !d.sort &&
    !d.statistics?.length &&
    d.measures.length === 1 &&
    m?.id === "views" &&
    m.operation === "metric" &&
    m.metric === "views"
  );
}
const periodOutputFields = [
  "currentViews",
  "previousViews",
  "deltaViews",
  "relativeChange",
  "baselineIndex",
] as const;
export type PrivateCanvasTimeMode =
  | "compareStoredPeriods"
  | "fillTimeGaps"
  | "resampleTime"
  | "runningHourlyMean";
export function privateCanvasTimeGraph(card: {
  readonly queries: readonly PrivateCanvasQuery[];
  readonly transforms: readonly z.output<typeof canvasTransformSchema>[];
  readonly visualization: z.output<typeof visualizationV2Schema>;
}) {
  const [q] = card.queries,
    [op] = card.transforms,
    v = card.visualization;
  if (op?.kind === "compareStoredPeriods") {
    if (
      !q ||
      !isPrivateStoredPeriodQuery(q) ||
      card.queries.length !== 1 ||
      card.transforms.length !== 1 ||
      op.inputs[0] !== q.id ||
      op.id === q.id ||
      v.mode !== "preset" ||
      v.presetId !== "table" ||
      v.overrides.length ||
      v.options.displayLimit ||
      Object.keys(v.bindings).length !== 1
    )
      return null;
    const refs = v.bindings.measures;
    return refs?.length === periodOutputFields.length &&
      periodOutputFields.every(
        (field, i) =>
          refs[i]?.datasetId === op.id && refs[i]?.fieldId === field,
      )
      ? { query: q, op }
      : null;
  }
  if (
    !q ||
    !isPrivateStoredHourQuery(q) ||
    card.queries.length !== 1 ||
    card.transforms.length !== 1 ||
    !op ||
    (op.kind !== "fillTimeGaps" &&
      op.kind !== "resampleTime" &&
      op.kind !== "runningHourlyMean") ||
    op.inputs[0] !== q.id ||
    op.id === q.id ||
    v.mode !== "preset" ||
    (v.presetId !== "table" && v.presetId !== "time-bar") ||
    v.overrides.length ||
    v.options.displayLimit ||
    Object.keys(v.bindings).length !== 2
  )
    return null;
  const check = (role: string, field: string) => {
    const refs = v.bindings[role];
    return (
      refs?.length === 1 &&
      refs[0]?.datasetId === op.id &&
      refs[0].fieldId === field
    );
  };
  const table = v.presetId === "table";
  return check(table ? "dimensions" : "time", "bucketStart") &&
    check(
      table ? "measures" : "value",
      op.kind === "runningHourlyMean" ? "prefixMeanViews" : "views",
    )
    ? { query: q, op }
    : null;
}

export const privateCanvasPreviewCardSchema = z
  .strictObject({
    ...canvasCardShape,
    queries: z
      .array(privateCanvasQuerySchema)
      .max(CANVAS_CONFIG_LIMITS.queriesPerCard),
  })
  .superRefine((card, ctx) => {
    validateCanvasCardGraph(card, ctx);
    if (
      card.transforms.some(
        (t) =>
          t.kind === "fillTimeGaps" ||
          t.kind === "resampleTime" ||
          t.kind === "runningHourlyMean" ||
          t.kind === "compareStoredPeriods",
      ) &&
      !privateCanvasTimeGraph(card)
    )
      ctx.addIssue({
        code: "custom",
        path: ["transforms"],
        message:
          "Use one unfiltered hourly Visit Views query and bind its covered output.",
      });
    for (const query of card.queries) {
      if (isPrivateCanvasConversionQuery(query)) {
        if (!privateCanvasPageEventConversion(card))
          ctx.addIssue({
            code: "custom",
            path: ["visualization"],
            message:
              "Use a direct table bound to the event count, denominator, intersection and rate.",
          });
        continue;
      }
      if (isPrivateCanvasObservedQuery(query)) {
        if (!privateCanvasObservedHistogram(card))
          ctx.addIssue({
            code: "custom",
            path: ["visualization"],
            message:
              "Bind only band and its observed count to a direct table or category bar.",
          });
        continue;
      }
      if (query.kind !== "explore" || query.source.type === "site") continue;
      if (query.definition.source === "event") {
        if (
          !(isPrivateEventRankQuery(query)
            ? privateCanvasEventSiteRanking(card)
            : "scopedCapability" in query &&
                query.scopedCapability === "event.count_by_hour"
              ? privateCanvasHourlyEvent(card)
              : privateCanvasTargetedEventCount(card))
        )
          ctx.addIssue({
            code: "custom",
            path: ["visualization"],
            message:
              "Scoped Event requires a direct targeted count or its explicit site ranking or occurrence-hour series.",
          });
        continue;
      }
      const [measure] = query.definition.measures;
      if (
        measure?.operation === "metric" &&
        scopedVisitDistinctSemanticType(measure.metric) &&
        !hasDirectScalarBinding(card, query.id, measure.id)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["visualization"],
          message:
            "Scoped site-local distinct metrics require a direct scalar card.",
        });
      }
    }
  });

export type PrivateCanvasPreviewCard = z.output<
  typeof privateCanvasPreviewCardSchema
>;

/** Source preview substitutes only a single proven portable Explore query
 * on an existing card, without accepting an arbitrary draft. */
export function privateCanvasSourcePreviewQuery(
  card: PrivateCanvasPreviewCard,
) {
  const query = card.queries[0];
  return card.queries.length === 1 &&
    query?.kind === "explore" &&
    !isPrivateCanvasObservedQuery(query) &&
    !isPrivateCanvasConversionQuery(query) &&
    (query.definition.source === "visit"
      ? privateScopedVisitExploreQuery.shape.definition.safeParse(
          query.definition,
        ).success
      : privateCanvasTargetedEventCount(card) ||
        Boolean(
          privateCanvasEventSiteRanking(card) || privateCanvasHourlyEvent(card),
        ))
    ? query
    : null;
}

export function withPrivateCanvasPreviewSource(
  card: PrivateCanvasPreviewCard,
  source: DataSource,
): PrivateCanvasPreviewCard | null {
  const query = privateCanvasSourcePreviewQuery(card);
  if (!query) return null;
  const canonical =
    source.type === "sites"
      ? { ...source, siteIds: [...source.siteIds].sort() }
      : source;
  const parsed = privateCanvasPreviewCardSchema.safeParse({
    ...card,
    queries: [{ ...query, source: canonical }],
  });
  return parsed.success ? parsed.data : null;
}

export type DashboardCardV2 = z.output<typeof dashboardCardV2Schema>;
type CanvasTransform = DashboardCardV2["transforms"][number];

function validateCanvasLayout(
  config: {
    readonly cards: readonly { readonly id: string }[];
    readonly layout: z.output<typeof dashboardLayoutSchema>;
  },
  ctx: z.core.$RefinementCtx,
) {
  const cards = new Set<string>();
  config.cards.forEach((card, ix) => {
    if (cards.has(card.id))
      ctx.addIssue({
        code: "custom",
        path: ["cards", ix, "id"],
        message: "Duplicate card ID",
      });
    cards.add(card.id);
  });
  const placed = new Set<string>();
  config.layout.items.forEach((item, ix) => {
    if (!cards.has(item.cardId) || placed.has(item.cardId))
      ctx.addIssue({
        code: "custom",
        path: ["layout", "items", ix, "cardId"],
        message: "Unknown or duplicate layout card",
      });
    placed.add(item.cardId);
  });
  if (placed.size !== cards.size)
    ctx.addIssue({
      code: "custom",
      path: ["layout", "items"],
      message: "Missing layout card",
    });
}

const canvasConfigShape = {
  defaults: dashboardDefaultsSchema,
  layout: dashboardLayoutSchema,
};

export const dashboardConfigV2Schema = z
  .strictObject({
    version: z.literal(DASHBOARD_CONFIG_VERSION_V2),
    ...canvasConfigShape,
    cards: z.array(dashboardCardV2Schema).max(DASHBOARD_LIMITS.cards),
  })
  .superRefine(validateCanvasLayout);
export type DashboardConfigV2 = z.output<typeof dashboardConfigV2Schema>;

function needsPrivateCanvasStorage(query: PrivateCanvasQuery) {
  return (
    query.kind === "explore" &&
    (query.source.type !== "site" ||
      isPrivateCanvasObservedQuery(query) ||
      isPrivateCanvasConversionQuery(query))
  );
}

/** A private-only observed query requires V3 even when limited to one site.
 * Ordinary site-only portable dashboards retain their existing format. */
export const privateScopedDashboardConfigSchema = z
  .strictObject({
    version: z.literal(PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION),
    ...canvasConfigShape,
    cards: z.array(privateCanvasPreviewCardSchema).max(DASHBOARD_LIMITS.cards),
  })
  .superRefine((config, ctx) => {
    validateCanvasLayout(config, ctx);
    const observedPresets = new Map(
      config.cards.flatMap((card) =>
        privateCanvasObservedHistogram(card) &&
        card.visualization.mode === "preset"
          ? [[card.id, getCanvasPreset(card.visualization.presetId)] as const]
          : [],
      ),
    );
    config.layout.items.forEach((item, index) => {
      const preset = observedPresets.get(item.cardId);
      if (preset && !preset.allowedSizes.includes(item.size))
        ctx.addIssue({
          code: "custom",
          path: ["layout", "items", index, "size"],
          message:
            "This card size does not support the observed histogram preset.",
        });
    });
    if (
      !config.cards.some(
        (card) =>
          privateCanvasTimeGraph(card) ||
          card.queries.some(needsPrivateCanvasStorage),
      )
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["cards"],
        message:
          "Private storage requires a scoped or private-only Explore query",
      });
    }
  });

export type PrivateScopedDashboardConfig = z.output<
  typeof privateScopedDashboardConfigSchema
>;
/** A private V3 config must still contain at least one private-only query.
 * A temporary preview has no such storage restriction. */
export function keepsPrivateScopedCanvasSource(
  config: PrivateScopedDashboardConfig,
  cardId: string,
  source: DataSource,
): boolean {
  return (
    source.type !== "site" ||
    config.cards.some(
      (card) =>
        privateCanvasTimeGraph(card) ||
        (card.id === cardId
          ? card.queries.some(
              (q) =>
                isPrivateCanvasObservedQuery(q) ||
                isPrivateCanvasConversionQuery(q),
            )
          : card.queries.some(needsPrivateCanvasStorage)),
    )
  );
}

function hasDirectScalarBinding(
  card: {
    readonly queries: readonly unknown[];
    readonly transforms: readonly unknown[];
    readonly visualization: z.output<typeof visualizationV2Schema>;
  },
  queryId: string,
  fieldId: string,
) {
  const visual = card.visualization;
  return (
    card.queries.length === 1 &&
    !card.transforms.length &&
    visual.mode === "preset" &&
    visual.presetId === "metric" &&
    Object.keys(visual.bindings).length === 1 &&
    visual.bindings.value?.length === 1 &&
    visual.bindings.value[0]?.datasetId === queryId &&
    visual.bindings.value[0]?.fieldId === fieldId
  );
}

export function buildPrivateCanvasTimeCard(
  card: PrivateCanvasPreviewCard,
  mode: PrivateCanvasTimeMode,
  presetId: "table" | "time-bar" = "table",
): PrivateCanvasPreviewCard | null {
  const q = card.queries[0];
  if (!q) return null;
  const id = q.id === "time-grid" ? "time-grid-result" : "time-grid";
  const ref = (fieldId: string) => [{ datasetId: id, fieldId }];
  if (mode === "compareStoredPeriods") {
    if (q.source.type === "site") return null;
    const value = privateCanvasPreviewCardSchema.safeParse({
      ...card,
      queries: [
        {
          id: q.id,
          label: q.label,
          source: q.source,
          kind: "explore",
          context: { filterMode: "inherit", comparison: "off" },
          definition: {
            source: "visit",
            dimensions: [],
            measures: [{ id: "views", operation: "metric", metric: "views" }],
          },
        },
      ],
      transforms: [
        {
          id,
          kind: mode,
          inputs: [q.id],
          params: { basis: "previous-equal-elapsed" },
        },
      ],
      visualization: {
        mode: "preset",
        presetId: "table",
        presetVersion: 1,
        bindings: { measures: periodOutputFields.flatMap(ref) },
      },
    });
    return value.success ? value.data : null;
  }
  const parsed = privateCanvasPreviewCardSchema.safeParse({
    ...card,
    queries: [
      {
        id: q.id,
        label: q.label,
        source: q.source,
        kind: "explore",
        context: { filterMode: "independent", comparison: "never" },
        definition: {
          source: "visit",
          interval: "hour",
          dimensions: [
            { id: "bucketStart", field: { kind: "visit", field: "visitedAt" } },
          ],
          measures: [{ id: "views", operation: "metric", metric: "views" }],
        },
      },
    ],
    transforms: [
      {
        id,
        kind: mode,
        inputs: [q.id],
        params:
          mode === "fillTimeGaps"
            ? { missing: "confirmed-stored-absence" }
            : mode === "runningHourlyMean"
              ? { basis: "stored-views-per-actual-hour" }
              : { unit: "local-day", aggregate: "sum" },
      },
    ],
    visualization: {
      mode: "preset",
      presetId,
      presetVersion: 1,
      bindings:
        presetId === "table"
          ? {
              dimensions: ref("bucketStart"),
              measures: ref(
                mode === "runningHourlyMean" ? "prefixMeanViews" : "views",
              ),
            }
          : {
              time: ref("bucketStart"),
              value: ref(
                mode === "runningHourlyMean" ? "prefixMeanViews" : "views",
              ),
            },
    },
  });
  return parsed.success ? parsed.data : null;
}

export function buildPrivateCanvasPageEventConversionCard(
  cardId: string,
  title: string,
  source: DataSource,
  eventKey: string,
  queryId = "page-event",
): PrivateCanvasPreviewCard | null {
  const parsed = privateCanvasPreviewCardSchema.safeParse({
    id: cardId,
    title,
    queries: [
      {
        id: queryId,
        kind: "explore",
        source:
          source.type === "sites"
            ? { ...source, siteIds: [...source.siteIds].sort() }
            : source,
        context: { filterMode: "independent", comparison: "never" },
        definition: {
          source: "visitor",
          capability: "visitor.page_event_conversion",
          eventKey,
        },
      },
    ],
    transforms: [],
    visualization: {
      mode: "preset",
      presetId: "table",
      presetVersion: 1,
      bindings: {
        measures: PAGE_EVENT_CONVERSION_FIELDS.map((fieldId) => ({
          datasetId: queryId,
          fieldId,
        })),
      },
    },
  });
  return parsed.success ? parsed.data : null;
}

export function buildPrivateCanvasObservedCard(
  cardId: string,
  title: string,
  source: DataSource,
  capability: PrivateCanvasObservedCapability,
  presetId: "table" | "category-bar" = "category-bar",
  queryId = "observed",
): PrivateCanvasPreviewCard | null {
  const grain = capability === sessionBandCapability ? "session" : "visitor";
  const ref = (fieldId: string) => [{ datasetId: queryId, fieldId }];
  const band = ref("band");
  const count = ref(OBSERVED_FIXED_BAND_RECIPES[grain].fieldId);
  const parsed = privateCanvasPreviewCardSchema.safeParse({
    id: cardId,
    title,
    queries: [
      {
        id: queryId,
        kind: "explore",
        source:
          source.type === "sites"
            ? { ...source, siteIds: [...source.siteIds].sort() }
            : source,
        context: { filterMode: "independent", comparison: "never" },
        definition: { source: grain, capability },
      },
    ],
    transforms: [],
    visualization: {
      mode: "preset",
      presetId,
      presetVersion: 1,
      bindings:
        presetId === "table"
          ? { dimensions: band, measures: count }
          : { category: band, value: count },
    },
  });
  return parsed.success ? parsed.data : null;
}

export const privateCanvasAuthoredVisitMetrics = ["views", "visitors"] as const;
export type PrivateCanvasAuthoredVisitMetric =
  (typeof privateCanvasAuthoredVisitMetrics)[number];

export function isPrivateCanvasAuthoredVisitMetric(
  metric: string,
): metric is PrivateCanvasAuthoredVisitMetric {
  return metric === "views" || metric === "visitors";
}

function privateVisitCardQueryId(metric: PrivateCanvasAuthoredVisitMetric) {
  return "visit-" + metric;
}

/** The existing metric preset, ordinary Visit Explore, and saved V3 schema.
 * No alternate designer/config or metric definition is introduced. */
export function buildPrivateCanvasVisitCard(
  cardId: string,
  title: string,
  source: Exclude<DataSource, { type: "site" }>,
  metric: PrivateCanvasAuthoredVisitMetric = "views",
): PrivateCanvasPreviewCard | null {
  const queryId = privateVisitCardQueryId(metric);
  const canonical =
    source.type === "sites"
      ? { ...source, siteIds: [...source.siteIds].sort() }
      : source;
  const parsed = privateCanvasPreviewCardSchema.safeParse({
    id: cardId,
    title,
    queries: [
      {
        id: queryId,
        kind: "explore",
        source: canonical,
        context: { filterMode: "independent", comparison: "never" },
        definition: {
          source: "visit",
          measures: [{ id: metric, operation: "metric", metric }],
        },
      },
    ],
    transforms: [],
    visualization: {
      mode: "preset",
      presetId: "metric",
      presetVersion: 1,
      bindings: {
        value: [{ datasetId: queryId, fieldId: metric }],
      },
    },
  });
  return parsed.success ? parsed.data : null;
}

function privateCanvasIndependentVisitBasis(card: PrivateCanvasPreviewCard) {
  const [query] = card.queries;
  if (
    card.queries.length !== 1 ||
    query?.kind !== "explore" ||
    query.definition.source !== "visit" ||
    query.context.filterMode !== "independent" ||
    query.context.filterDsl ||
    query.context.scopePreference !== "auto" ||
    query.context.range ||
    query.context.comparison !== "never"
  )
    return null;
  const { dimensions, interval, measures, sort, statistics } = query.definition;
  const [measure] = measures;
  return measures.length === 1 &&
    measure?.operation === "metric" &&
    isPrivateCanvasAuthoredVisitMetric(measure.metric) &&
    measure.id === measure.metric &&
    query.id === privateVisitCardQueryId(measure.metric) &&
    !dimensions.length &&
    !interval &&
    !sort &&
    !statistics?.length
    ? { query, field: measure.id, metric: measure.metric }
    : null;
}

/** This edit may name the existing Views field, not define another query,
 * combine rows, change facts, or mutate an identity-counting card. */
export const privateCanvasVisitProjectSchema = z.strictObject({
  id,
  as: id,
  label: z.string().trim().min(1).max(80),
});
export type PrivateCanvasVisitProject = z.output<
  typeof privateCanvasVisitProjectSchema
>;

export function privateCanvasVisitProjectState(card: PrivateCanvasPreviewCard) {
  const basis = privateCanvasIndependentVisitBasis(card);
  const visual = card.visualization;
  if (
    basis?.metric !== "views" ||
    basis.query.source.type === "site" ||
    basis.query.context.operandFilterDsl ||
    visual.mode !== "preset" ||
    visual.presetId !== "metric" ||
    visual.overrides.length ||
    Object.keys(visual.bindings).length !== 1 ||
    visual.bindings.value?.length !== 1
  )
    return null;
  const [binding] = visual.bindings.value;
  const [step] = card.transforms;
  if (!step && hasDirectScalarBinding(card, basis.query.id, basis.field))
    return { queryId: basis.query.id, project: null };
  if (
    !step ||
    card.transforms.length !== 1 ||
    step.kind !== "project" ||
    step.inputs.length !== 1 ||
    step.inputs[0] !== basis.query.id ||
    step.params.fields.length !== 1 ||
    binding?.datasetId !== step.id
  )
    return null;
  const [field] = step.params.fields;
  if (
    field?.fieldId !== "views" ||
    !field.as ||
    field.as === field.fieldId ||
    binding.fieldId !== field.as ||
    field.label !== field.label?.trim()
  )
    return null;
  const result = privateCanvasVisitProjectSchema.safeParse({
    id: step.id,
    as: field.as,
    label: field.label,
  });
  return result.success
    ? { queryId: basis.query.id, project: result.data }
    : null;
}

export function applyPrivateCanvasVisitProject(
  saved: PrivateCanvasPreviewCard,
  project: PrivateCanvasVisitProject | null,
): PrivateCanvasPreviewCard | null {
  const state = privateCanvasVisitProjectState(saved);
  if (!state || (project && project.id === state.queryId)) return null;
  const parsed = privateCanvasPreviewCardSchema.safeParse({
    ...saved,
    transforms: project
      ? [
          {
            id: project.id,
            kind: "project",
            inputs: [state.queryId],
            params: {
              fields: [
                { fieldId: "views", as: project.as, label: project.label },
              ],
            },
          },
        ]
      : [],
    visualization: {
      ...saved.visualization,
      bindings: {
        value: [
          project
            ? { datasetId: project.id, fieldId: project.as }
            : { datasetId: state.queryId, fieldId: "views" },
        ],
      },
    },
  });
  return parsed.success && privateCanvasVisitProjectState(parsed.data)
    ? parsed.data
    : null;
}

/** Preserve the truthful scope note for an exactly transparent Views
 * projection. Identity metrics still require their original direct binding. */
export function privateCanvasIndependentVisitMetric(
  card: PrivateCanvasPreviewCard,
): PrivateCanvasAuthoredVisitMetric | null {
  const basis = privateCanvasIndependentVisitBasis(card);
  if (!basis) return null;
  return hasDirectScalarBinding(card, basis.query.id, basis.field) ||
    (basis.metric === "views" && privateCanvasVisitProjectState(card))
    ? basis.metric
    : null;
}

/** Internal paired-DAG admission only: one direct scoped Visit.views card,
 * not a new transform, stored capability or way to enable Compare. */
export function privateCanvasPairedVisitViewsCard(
  card: PrivateCanvasPreviewCard,
) {
  const [query] = card.queries;
  if (
    query?.kind !== "explore" ||
    query.source.type === "site" ||
    query.definition.source !== "visit" ||
    query.context.filterMode !== "inherit" ||
    query.context.comparison === "never" ||
    query.context.comparison === "previous"
  )
    return null;
  const { dimensions, measures, interval, sort, statistics } = query.definition;
  const [field] = measures;
  if (
    dimensions.length ||
    measures.length !== 1 ||
    field?.operation !== "metric" ||
    field.metric !== "views" ||
    interval ||
    sort ||
    statistics?.length ||
    !hasDirectScalarBinding(card, query.id, field.id)
  )
    return null;
  return { queryId: query.id, fieldId: field.id };
}

export function isPrivateEventRankQuery(query: PrivateCanvasQuery): boolean {
  return (
    "scopedCapability" in query &&
    query.scopedCapability === "event.count_by_site"
  );
}

/** A rank is a closed authenticated capability; never infer it from a scalar or a public Event field. */
function privateCanvasEventGroup(
  card: PrivateCanvasPreviewCard,
  hourly: boolean,
) {
  const [q] = card.queries;
  const v = card.visualization;
  if (
    !q ||
    q.kind !== "explore" ||
    q.source.type === "site" ||
    !("scopedCapability" in q) ||
    q.scopedCapability !==
      (hourly ? "event.count_by_hour" : "event.count_by_site") ||
    card.queries.length !== 1 ||
    card.transforms.length ||
    q.definition.source !== "event" ||
    !(hourly
      ? isTargetedEventHourly(q.definition)
      : isTargetedEventCount(q.definition)) ||
    q.definition.eventTargets?.length !== 1 ||
    typeof q.definition.eventTargets[0] !== "string" ||
    !privateCanvasEventKey.safeParse(q.definition.eventTargets[0]).success ||
    q.definition.measures[0]?.id !== "events" ||
    q.context.comparison !== "never" ||
    q.context.filterMode !== "independent" ||
    q.context.filterDsl ||
    q.context.operandFilterDsl ||
    q.context.range ||
    !["auto", "event"].includes(q.context.scopePreference) ||
    v.mode !== "preset" ||
    v.presetId !== (hourly ? "time-bar" : "table") ||
    (hourly && v.options.stack && v.options.stack !== "none") ||
    v.overrides.length ||
    v.options.displayLimit ||
    Object.keys(v.bindings).length !== 2
  )
    return null;
  const dims = hourly ? v.bindings.time : v.bindings.dimensions,
    measures = hourly ? v.bindings.value : v.bindings.measures;
  return dims?.length === 1 &&
    dims[0]?.datasetId === q.id &&
    dims[0].fieldId === (hourly ? "hour" : "site") &&
    measures?.length === 1 &&
    measures[0]?.datasetId === q.id &&
    measures[0].fieldId === "events"
    ? { queryId: q.id, eventKey: q.definition.eventTargets[0] }
    : null;
}

export function privateCanvasEventSiteRanking(card: PrivateCanvasPreviewCard) {
  const group = privateCanvasEventGroup(card, false);
  return group ? { queryId: group.queryId, siteFieldId: "site" } : null;
}
export function privateCanvasHourlyEvent(card: PrivateCanvasPreviewCard) {
  const group = privateCanvasEventGroup(card, true);
  return group ? { ...group, timeFieldId: "hour" } : null;
}

export function buildPrivateCanvasEventRankingCard(
  cardId: string,
  title: string,
  source: Exclude<DataSource, { type: "site" }>,
  eventKey: string,
  capability:
    "event.count_by_site" | "event.count_by_hour" = "event.count_by_site",
): PrivateCanvasPreviewCard | null {
  const hourly = capability === "event.count_by_hour";
  const id = hourly ? "event-hours" : "event-sites";
  const parsed = privateCanvasPreviewCardSchema.safeParse({
    id: cardId,
    title,
    queries: [
      {
        id,
        kind: "explore",
        scopedCapability: capability,
        source:
          source.type === "sites"
            ? { ...source, siteIds: [...source.siteIds].sort() }
            : source,
        context: { filterMode: "independent", comparison: "never" },
        definition: {
          source: "event",
          grain: "event",
          eventTargets: [eventKey],
          ...(hourly ? SCOPED_EVENT_HOUR : {}),
          measures: [{ id: "events", operation: "count", entity: "event" }],
        },
      },
    ],
    transforms: [],
    visualization: {
      mode: "preset",
      presetId: hourly ? "time-bar" : "table",
      presetVersion: 1,
      bindings: hourly
        ? {
            time: [{ datasetId: id, fieldId: "hour" }],
            value: [{ datasetId: id, fieldId: "events" }],
          }
        : {
            dimensions: [{ datasetId: id, fieldId: "site" }],
            measures: [{ datasetId: id, fieldId: "events" }],
          },
    },
  });
  return parsed.success ? parsed.data : null;
}

function privateCanvasTargetedEventCount(card: PrivateCanvasPreviewCard) {
  const [query] = card.queries;
  if (
    query?.kind !== "explore" ||
    query.definition.source !== "event" ||
    !isTargetedEventCount(query.definition) ||
    query.context.comparison !== "never" ||
    query.context.filterDsl ||
    query.context.operandFilterDsl ||
    !["auto", "event"].includes(query.context.scopePreference)
  )
    return false;
  return hasDirectScalarBinding(
    card,
    query.id,
    query.definition.measures[0]!.id,
  );
}

/** Private current-period ranking as a direct table over the existing Visit
 * site dimension. No compare, transformation, additional dimensions, ranks
 * from other query families, or ranking ordered by labels. */
export function privateCanvasSiteRanking(card: PrivateCanvasPreviewCard) {
  const [query] = card.queries;
  const visual = card.visualization;
  if (
    card.queries.length !== 1 ||
    card.transforms.length ||
    query?.kind !== "explore" ||
    query.context.comparison !== "never" ||
    query.definition.source !== "visit" ||
    visual.mode !== "preset" ||
    visual.presetId !== "table" ||
    Object.keys(visual.bindings).length !== 2 ||
    visual.bindings.dimensions?.length !== 1 ||
    visual.bindings.measures?.length !== 1
  )
    return null;
  const definition = query.definition;
  const [dimension] = definition.dimensions;
  const [measure] = definition.measures;
  if (
    definition.dimensions.length !== 1 ||
    dimension?.field.field !== "site" ||
    definition.measures.length !== 1 ||
    measure?.operation !== "metric" ||
    measure.metric !== "views" ||
    definition.interval ||
    definition.statistics?.length ||
    definition.sort?.direction !== "desc" ||
    definition.sort.id !== measure.id
  )
    return null;
  const [label] = visual.bindings.dimensions;
  const [value] = visual.bindings.measures;
  return label?.datasetId === query.id &&
    label.fieldId === dimension.id &&
    value?.datasetId === query.id &&
    value.fieldId === measure.id
    ? { queryId: query.id, siteFieldId: dimension.id }
    : null;
}

export const PRIVATE_HOURLY_VISIT_MAX_POINTS = 100;

/** Current-only, direct hourly traffic bars. The existing line preset is
 * different: it can connect across absent buckets and hide isolated samples. */
export function privateCanvasHourlyVisit(card: PrivateCanvasPreviewCard) {
  const [query] = card.queries;
  const visual = card.visualization;
  if (
    card.queries.length !== 1 ||
    card.transforms.length ||
    query?.kind !== "explore" ||
    query.definition.source !== "visit" ||
    query.context.comparison !== "never" ||
    query.context.filterMode !== "inherit" ||
    query.context.filterDsl ||
    query.context.operandFilterDsl ||
    query.context.scopePreference !== "auto" ||
    visual.mode !== "preset" ||
    visual.presetId !== "time-bar" ||
    visual.overrides.length ||
    visual.options.displayLimit ||
    (visual.options.stack && visual.options.stack !== "none") ||
    Object.keys(visual.bindings).length !== 2 ||
    visual.bindings.time?.length !== 1 ||
    visual.bindings.value?.length !== 1
  )
    return null;
  const { dimensions, measures, interval, sort, statistics } = query.definition;
  const [time] = dimensions;
  const [measure] = measures;
  if (
    dimensions.length !== 1 ||
    time?.field.field !== "visitedAt" ||
    measures.length !== 1 ||
    measure?.operation !== "metric" ||
    measure.metric !== "views" ||
    interval !== "hour" ||
    statistics?.length ||
    (sort && (sort.id !== time.id || sort.direction !== "asc"))
  )
    return null;
  const [bucket] = visual.bindings.time;
  const [value] = visual.bindings.value;
  return bucket?.datasetId === query.id &&
    bucket.fieldId === time.id &&
    value?.datasetId === query.id &&
    value.fieldId === measure.id
    ? { queryId: query.id, timeFieldId: time.id }
    : null;
}

/** The only portable configuration that the limited private editor can take over. */
export function privateCanvasConversionCard(config: DashboardConfigV2) {
  const [card] = config.cards;
  if (
    config.cards.length !== 1 ||
    !card ||
    card.transforms.length ||
    config.defaults.filterDsl ||
    config.defaults.scopePreference !== "auto"
  )
    return null;
  const query = privateCanvasSourcePreviewQuery(card);
  if (!query || query.source.type !== "site") return null;
  if (query.definition.source === "event")
    return { card, source: query.source };
  if (
    query.context.filterDsl ||
    query.context.operandFilterDsl ||
    query.context.scopePreference !== "auto"
  )
    return null;
  if (privateCanvasSiteRanking(card) || privateCanvasHourlyVisit(card))
    return { card, source: query.source };
  if (
    query.definition.dimensions.length ||
    query.definition.interval ||
    query.definition.sort ||
    query.definition.measures.length !== 1
  )
    return null;
  const measure = query.definition.measures[0];
  if (!measure || !hasDirectScalarBinding(card, query.id, measure.id))
    return null;
  return { card, source: query.source };
}

export function samePrivateCanvasSource(a: DataSource, b: DataSource): boolean {
  if (a.type === "site") return b.type === "site" && a.siteId === b.siteId;
  if (a.type === "team") return b.type === "team" && a.teamId === b.teamId;
  return (
    b.type === "sites" &&
    JSON.stringify([...a.siteIds].sort()) ===
      JSON.stringify([...b.siteIds].sort())
  );
}

export const dashboardConfigInputSchema = z.union([
  dashboardConfigV2Schema,
  dashboardConfigSchema,
]);
export const dashboardCardInputSchema = z.union([
  dashboardCardV2Schema,
  dashboardConfigSchema.shape.cards.element,
]);

/**
 * Fields earlier Canvas releases wrote that no longer mean anything: the V1
 * archive on a converted card and the V1 palette switch. Stored rows and
 * clients that still send them are accepted; the fields are dropped before
 * the strict schemas read the config. Returns the input when it has none.
 */
export function dropRetiredCanvasFields(value: unknown): unknown {
  const isRecord = (item: unknown): item is Record<string, unknown> =>
    typeof item === "object" && item !== null && !Array.isArray(item);
  const card = (item: unknown): unknown => {
    if (!isRecord(item)) return item;
    const visual = item.visualization;
    const options = isRecord(visual) ? visual.options : undefined;
    const palette =
      isRecord(options) && Object.hasOwn(options, "legacyPalette");
    if (!Object.hasOwn(item, "legacy") && !palette) return item;
    const { legacy: _legacy, ...rest } = item;
    if (!palette || !isRecord(visual) || !isRecord(options)) return rest;
    const { legacyPalette: _palette, ...kept } = options;
    return { ...rest, visualization: { ...visual, options: kept } };
  };
  if (!isRecord(value)) return value;
  const stored = value.cards;
  if (!Array.isArray(stored)) return card(value);
  const cards = stored.map(card);
  return cards.every((item, index) => item === stored[index])
    ? value
    : { ...value, cards };
}

function fromEntries<T>(
  entries: readonly (readonly [string, T])[],
): Record<string, T> {
  return Object.fromEntries(entries);
}
function semantics(value: Readonly<Record<string, unknown>>) {
  return knownSemanticParams.parse(
    fromEntries(
      Object.entries(value).filter(
        ([key, item]) =>
          Object.hasOwn(knownSemanticParams.shape, key) &&
          typeof item === "string" &&
          item.length <= 2_000,
      ),
    ),
  );
}
/** The source parameters a query understands; anything else is dropped. */
function knownSources(value: Binding["sourceParams"]) {
  return knownSourceParams.parse(
    fromEntries(
      Object.entries(value).filter(([key]) =>
        Object.hasOwn(knownSourceParams.shape, key),
      ),
    ),
  );
}
function fixed(
  binding: Binding,
  slotType: NonNullable<DashboardCard["slots"][string]["type"]>,
): z.output<typeof fixedQuery> | z.output<typeof realtimeQuery> {
  const common = {
    id: binding.id,
    ...(binding.label === undefined ? {} : { label: binding.label }),
    source: binding.source,
    context: binding.context,
    sourceParams: knownSources(binding.sourceParams),
    semanticParams: semantics(slotType.semanticParams),
  };
  if (
    slotType.definitionId === "realtime.active-visitors" &&
    slotType.shape === "scalar"
  )
    return {
      ...common,
      kind: "realtime",
      definitionId: slotType.definitionId,
      shape: "scalar",
    };
  return {
    ...common,
    kind: "fixed",
    definitionId: slotType.definitionId,
    shape: slotType.shape,
  };
}
function reference(datasetId: string, fieldId: string): ColumnRef {
  return columnRefSchema.parse({ datasetId, fieldId });
}

/** Counts a traffic breakdown reads on every row, in V1 table order. */
const TRAFFIC_COUNTS = ["views", "visitors", "sessions"] as const;

function addRoles(
  roles: Record<string, ColumnRef[]>,
  type: DashboardCard["visualization"]["type"],
  preset: PresetId,
  slotType: NonNullable<DashboardCard["slots"][string]["type"]>,
  datasetId: string,
): void {
  const { shape } = slotType;
  const add = (role: string, field: string, unique = false) => {
    if (unique && roles[role]?.length) return;
    (roles[role] ??= []).push(reference(datasetId, field));
  };
  switch (preset) {
    case "metric":
      add("value", "value");
      break;
    case "metric-list":
      add("values", "value");
      break;
    case "line":
    case "area":
    case "time-bar":
      add("time", "time", true);
      add("value", "value");
      break;
    case "category-bar":
      add("category", "category", true);
      add("value", "value");
      break;
    case "donut":
    case "ratio-bar":
      add("category", "category");
      add("weight", "value");
      break;
    case "table":
      add("dimensions", shape === "category-series" ? "category" : "dimension");
      // A V1 table of a traffic breakdown showed all three counts; a V1
      // ranking showed its one value.
      if (
        type === "table" &&
        shape === "category-series" &&
        slotType.definitionId.startsWith("traffic.")
      )
        for (const field of TRAFFIC_COUNTS) add("measures", field);
      else add("measures", "value");
      break;
    case "funnel":
      add("step", "step");
      add("count", "count");
      add("conversion", "conversion");
      break;
    case "geo-map":
      add("location", "location");
      add("value", "value");
      break;
    case "heatmap":
      add("x", "x");
      add("y", "y");
      add("value", "value");
      break;
    case "retention":
      add("cohort", "cohort");
      add("age", "age");
      add("retention", "retention");
      break;
    case "radar":
      // Fixed category reads name their axis field "category".
      add("dimension", shape === "category-series" ? "category" : "dimension");
      add("value", "value");
      break;
  }
}

/** The V1 options that still mean something: a tile's trend and a note's text. */
function convertedOptions(card: DashboardCard): Record<string, unknown> {
  const { options, type } = card.visualization;
  if (type === "text")
    return typeof options.text === "string" ? { text: options.text } : {};
  if (
    type === "metric" &&
    (options.trend === "area" ||
      options.trend === "sparkline" ||
      options.trend === "off")
  )
    return { trend: options.trend };
  return {};
}

/**
 * A Web Vitals tile is rated great, needs improvement or poor, as on the
 * performance page: the bands start at zero, the good limit and the poor
 * limit, and a value on a limit keeps the better rating.
 */
function webVitalThreshold(definitionId: string) {
  const metric = definitionId.startsWith("performance.")
    ? definitionId.slice("performance.".length)
    : "";
  if (!Object.hasOwn(METRIC_THRESHOLDS, metric)) return undefined;
  const { good, poor } =
    METRIC_THRESHOLDS[metric as keyof typeof METRIC_THRESHOLDS];
  return [
    { value: 0, color: { kind: "semanticRole", role: "threshold-good" } },
    { value: good, color: { kind: "semanticRole", role: "threshold-warn" } },
    { value: poor, color: { kind: "semanticRole", role: "threshold-bad" } },
  ] as const;
}

function formulaInputs(
  original: Binding,
  shape: "scalar" | "time-series",
  params: CalculatedParams,
  reserve: (bindingId: string, key: OperandKey) => string,
) {
  const parsed = parseFormula(params.formula);
  if (!parsed.ok) return null;
  const queries: DashboardQueryV2[] = [];
  const variables: { name: string; ref: ColumnRef }[] = [];
  for (const key of parsed.operands) {
    const operand = params.operands[key];
    if (!operand) return null;
    const binding: Binding = {
      id: reserve(original.id, key),
      source: operand.source === "inherit" ? original.source : operand.source,
      context: original.context,
      sourceParams:
        operand.goalId === undefined ? {} : { goalId: operand.goalId },
    };
    const query = fixed(binding, {
      definitionId: operand.definitionId,
      shape,
      semanticParams: operand.semanticParams,
    });
    queries.push({
      ...query,
      context: {
        ...query.context,
        ...(operand.filterDsl ? { operandFilterDsl: operand.filterDsl } : {}),
      },
    });
    variables.push({ name: key, ref: reference(query.id, "value") });
  }
  const transform: CanvasTransform = {
    id: original.id,
    kind: "formula",
    inputs: queries.map((query) => query.id),
    params: {
      dialect: "legacy-af",
      outputs: [
        {
          fieldId: "value",
          expression: params.formula,
          variables,
          ...(original.label ? { label: original.label } : {}),
        },
      ],
    },
  };
  return { queries, transform };
}

/** Provider reads a query costs for one window. A fixed report over a site
 * set reads each site; Explore reads the whole set at once. */
function providerReads(query: DashboardQueryV2) {
  return query.kind !== "explore" && query.source.type === "sites"
    ? query.source.siteIds.length
    : 1;
}

/** A query that reads the same figure per time bucket, when one exists. */
function historyOf(query: DashboardQueryV2, id: string) {
  if (
    query.kind !== "fixed" ||
    query.shape !== "scalar" ||
    !definitionsForShape("time-series", query.source.type).some(
      (definition) => definition.id === query.definitionId,
    )
  )
    return null;
  return { ...query, id, shape: "time-series" as const };
}

/**
 * Deterministic V1→V2 conversion; never mutates or persists the input. The
 * result is an ordinary V2 card: nothing records that it was converted, and
 * it renders, reads and saves like any other.
 */
export function migrateDashboardCardV1(card: DashboardCard): DashboardCardV2 {
  const type = card.visualization.type;
  const presetId = mapLegacyPreset(type, card.visualization.options);
  const options = convertedOptions(card);
  const taken = new Set(
    Object.values(card.slots).flatMap((slot) => slot.bindings.map((b) => b.id)),
  );
  const unique = (base: string) => {
    let index = 0;
    let candidate: string;
    do {
      const suffix = index ? "-" + String(index) : "";
      candidate = base.slice(0, 64 - suffix.length) + suffix;
      index++;
    } while (taken.has(candidate));
    taken.add(candidate);
    return candidate;
  };
  const reserve = (bindingId: string, key: OperandKey) => {
    // Preserve the derived ID when an unrelated earlier binding is changed.
    // The collision check (including authored IDs) is exact, not hash-based.
    let hash = 2166136261;
    for (let i = 0; i < bindingId.length; i++)
      hash = Math.imul(hash ^ bindingId.charCodeAt(i), 16777619);
    const suffix = "-m-" + key + "-" + (hash >>> 0).toString(36);
    return unique(bindingId.slice(0, 60 - suffix.length) + suffix);
  };
  const queries: DashboardQueryV2[] = [];
  const transforms: CanvasTransform[] = [];
  const bindings: Record<string, ColumnRef[]> = {};
  const overrides: DashboardCardV2["visualization"]["overrides"] = [];
  const fits = (more: number, moreTransforms = 0) =>
    queries.length + more <= CANVAS_CONFIG_LIMITS.queriesPerCard &&
    transforms.length + moreTransforms <=
      CANVAS_CONFIG_LIMITS.transformsPerCard;
  for (const [slotId, slot] of Object.entries(card.slots)) {
    const definition = VISUALIZATIONS[type].slots.find((item) =>
      item.repeatable ? slotId.startsWith(item.id + "-") : slotId === item.id,
    );
    if (!slot.type || !definition) continue;
    for (const [bindingIndex, binding] of slot.bindings.entries()) {
      // Bindings V1 itself never drew are not carried over.
      if (
        bindingIndex >= definition.maxBindings ||
        !definition.shapes.includes(slot.type.shape)
      )
        continue;
      if (slot.type.definitionId === "calculated") {
        const settings = calculatedParamsSchema.safeParse(
          slot.type.semanticParams,
        );
        const shape = slot.type.shape;
        if (
          !settings.success ||
          (shape !== "scalar" && shape !== "time-series")
        )
          continue;
        const compiled = formulaInputs(binding, shape, settings.data, reserve);
        if (!compiled || !fits(compiled.queries.length, 1)) continue;
        queries.push(...compiled.queries);
        transforms.push(compiled.transform);
        overrides.push({
          ref: reference(binding.id, "value"),
          style: {
            format:
              settings.data.format.kind === "number"
                ? "integer"
                : settings.data.format.kind,
            decimals: settings.data.format.decimals,
            polarity:
              settings.data.polarity === "higher-better"
                ? "positive-up"
                : settings.data.polarity === "lower-better"
                  ? "negative-up"
                  : "neutral",
          },
        });
      } else {
        if (!fits(1)) continue;
        queries.push(fixed(binding, slot.type));
      }
      addRoles(bindings, type, presetId, slot.type, binding.id);
    }
  }
  if (presetId === "metric") {
    const value = bindings.value?.[0];
    const lead = queries.find((query) => query.id === value?.datasetId);
    const threshold =
      lead && lead.kind !== "explore"
        ? webVitalThreshold(lead.definitionId)
        : undefined;
    if (threshold) options.threshold = threshold;
    // V1 drew a tile's history from a second read of the same figure per
    // bucket. Here that read is an ordinary query bound to the trend role,
    // after the figure's own queries so the figure is read first.
    if (value && options.trend !== "off") {
      const formula = transforms.find((item) => item.id === value.datasetId);
      const sources = formula
        ? formula.inputs.map((id) => queries.find((query) => query.id === id))
        : [queries.find((query) => query.id === value.datasetId)];
      const twins = sources.map((query) =>
        query ? historyOf(query, unique(query.id + "-trend")) : null,
      );
      // Like V1, a history the card's read budget cannot finish for both
      // the current and the reference window is not started at all.
      const reads = [...queries, ...twins].reduce(
        (total, query) => total + (query ? providerReads(query) : 0),
        0,
      );
      if (
        twins.every((twin) => twin !== null) &&
        fits(twins.length, formula ? 1 : 0) &&
        reads * 2 <= CANVAS_CONFIG_LIMITS.readsPerCard
      ) {
        const ids = new Map(
          sources.map((query, index) => [query!.id, twins[index]!.id]),
        );
        queries.push(...twins);
        let trendId = twins[0]!.id;
        if (formula && formula.kind === "formula") {
          trendId = unique(formula.id + "-trend");
          transforms.push({
            ...formula,
            id: trendId,
            inputs: formula.inputs.map((id) => ids.get(id) ?? id),
            params: {
              ...formula.params,
              outputs: formula.params.outputs.map((output) => ({
                ...output,
                variables: output.variables.map((variable) => ({
                  ...variable,
                  ref: {
                    ...variable.ref,
                    datasetId:
                      ids.get(variable.ref.datasetId) ?? variable.ref.datasetId,
                  },
                })),
              })),
            },
          });
        }
        bindings.trend = [reference(trendId, "value")];
      }
    }
  }
  return dashboardCardV2Schema.parse({
    id: card.id,
    title: card.title,
    description: card.description,
    queries,
    transforms,
    visualization: {
      mode: "preset",
      presetId,
      presetVersion: 1,
      bindings,
      options,
      overrides,
    },
  });
}

export function migrateDashboardConfigV1(
  config: DashboardConfig,
): DashboardConfigV2 {
  return dashboardConfigV2Schema.parse({
    version: DASHBOARD_CONFIG_VERSION_V2,
    defaults: config.defaults,
    layout: config.layout,
    cards: config.cards.map(migrateDashboardCardV1),
  });
}

export type DashboardConfigNormalization =
  | {
      ok: true;
      config: DashboardConfigV2;
      storedVersion: 1 | 2;
      migrated: boolean;
    }
  | {
      ok: false;
      reason: "too_large" | "invalid" | "unsupported_version";
      issues: readonly string[];
    };

export function normalizeDashboardConfig(
  json: string,
  storedVersion: number,
): DashboardConfigNormalization {
  if (storedVersion !== 1 && storedVersion !== 2)
    return { ok: false, reason: "unsupported_version", issues: [] };
  if (new TextEncoder().encode(json).byteLength > DASHBOARD_LIMITS.configBytes)
    return { ok: false, reason: "too_large", issues: [] };
  if (storedVersion === 1) {
    const parsed = parseDashboardConfig(json);
    if (!parsed.ok) return parsed;
    try {
      return {
        ok: true,
        config: migrateDashboardConfigV1(parsed.config),
        storedVersion,
        migrated: true,
      };
    } catch {
      return {
        ok: false,
        reason: "invalid",
        issues: ["V1 config could not be normalized"],
      };
    }
  }
  try {
    const parsed = dashboardConfigV2Schema.safeParse(
      dropRetiredCanvasFields(JSON.parse(json)),
    );
    return parsed.success
      ? { ok: true, config: parsed.data, storedVersion, migrated: false }
      : {
          ok: false,
          reason: "invalid",
          issues: parsed.error.issues.map(
            (issue) => issue.path.join(".") + ": " + issue.message,
          ),
        };
  } catch {
    return { ok: false, reason: "invalid", issues: ["Invalid config JSON"] };
  }
}

export type PrivateCanvasConfigNormalization =
  | (Extract<DashboardConfigNormalization, { ok: true }> & {
      kind: "portable";
    })
  | Extract<DashboardConfigNormalization, { ok: false }>
  | {
      ok: true;
      kind: "private-scoped";
      config: PrivateScopedDashboardConfig;
      storedVersion: typeof PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION;
      migrated: false;
    };

/** Parse the real definition, not a projected/public approximation. A
 * "private-scoped" result is a representation boundary, not authorization;
 * a host must still check the actual sources before deciding what to expose. */
export function normalizePrivateCanvasConfig(
  json: string,
  storedVersion: number,
): PrivateCanvasConfigNormalization {
  if (storedVersion !== PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION) {
    const portable = normalizeDashboardConfig(json, storedVersion);
    return portable.ok ? { ...portable, kind: "portable" } : portable;
  }
  if (new TextEncoder().encode(json).byteLength > DASHBOARD_LIMITS.configBytes)
    return { ok: false, reason: "too_large", issues: [] };
  try {
    const scoped = privateScopedDashboardConfigSchema.safeParse(
      JSON.parse(json),
    );
    return scoped.success
      ? {
          ok: true,
          kind: "private-scoped",
          config: scoped.data,
          storedVersion,
          migrated: false,
        }
      : {
          ok: false,
          reason: "invalid",
          issues: scoped.error.issues.map(
            (issue) => issue.path.join(".") + ": " + issue.message,
          ),
        };
  } catch {
    return { ok: false, reason: "invalid", issues: ["Invalid config JSON"] };
  }
}

/** Revalidate and retain the complete source. No downcast to public V2. */
export function serializePrivateScopedDashboardConfig(
  config: PrivateScopedDashboardConfig,
): string | null {
  const parsed = privateScopedDashboardConfigSchema.safeParse(config);
  return parsed.success ? serializeCanvasConfig(parsed.data) : null;
}

export function serializeDashboardConfigV2(
  config: DashboardConfigV2,
): string | null {
  return serializeCanvasConfig(config);
}

function serializeCanvasConfig(
  config: DashboardConfigV2 | PrivateScopedDashboardConfig,
): string | null {
  try {
    const json = JSON.stringify(config);
    return new TextEncoder().encode(json).byteLength <=
      DASHBOARD_LIMITS.configBytes
      ? json
      : null;
  } catch {
    return null;
  }
}

export function isDashboardConfigV2(
  value: z.output<typeof dashboardConfigInputSchema>,
): value is DashboardConfigV2 {
  return "version" in value;
}

/** Safety check before a save; retain an unknown old definition only at its
 * unchanged dataset identity, while newly authored fixed providers must be real. */
export function dashboardV2UnknownQueries(config: DashboardConfigV2): string[] {
  return config.cards.flatMap((card) =>
    card.queries.flatMap((query) =>
      query.kind === "explore" || dataDefinition(query.definitionId)
        ? []
        : [card.id + "." + query.id],
    ),
  );
}

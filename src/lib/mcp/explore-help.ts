import { STORED_EVENT_SOURCES } from "@insightflare/sdk-core/registry";
import { z } from "zod";

import {
  EXPLORE_MAX_1D_EDGES,
  EXPLORE_MAX_2D_EDGES,
  EXPLORE_MAX_DISTRIBUTION_CELLS,
  EXPLORE_MAX_STATS_AND_MEASURES,
  type ExploreStatisticValue,
} from "@/lib/analytics/explore-statistic-contract";
import {
  entityExploreProjectionDenied,
  EVENT_EXPLORE_DEADLINE_MS,
  eventExploreProjectionDenied,
  visitExploreProjectionDenied,
} from "@/lib/edge/analytics/application/event-explore-policy";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import { analyticsFilterFieldsForPrincipal } from "@/lib/edge/analytics/contract/filter-access";
import { EventFieldRefSchema } from "@/lib/edge/analytics/contract/operations/events";
import {
  ExploreParamsSchema,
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
import { EXPLORE_READ_LIMITS } from "@/lib/edge/analytics/contract/query-limit";

import type { ScopePrincipal } from "./contract";

const statistics = {
  median: "Type-7 50th percentile.",
  percentile:
    "Supply percentile from 0 to 1. Type-7 ranks and linearly interpolates valid values.",
  variance_population:
    "Population variance divides squared deviations by n. The unit is squared.",
  variance_sample:
    "Sample variance divides by n-1; fewer than two valid values gives null.",
  stddev_population: "Square root of population variance; original field unit.",
  stddev_sample:
    "Square root of sample variance; fewer than two valid values gives null.",
  weighted_avg:
    "Supply a numeric weight field. Pair value and weight on the same fact; weights must be nonnegative and positive total weight is required.",
  first: "First valid value by fact time, with stable fact ID breaking ties.",
  last: "Last valid value by fact time, with stable fact ID breaking ties.",
  range: "Maximum minus minimum of valid facts.",
  iqr: "Type-7 upper quartile minus lower quartile.",
  box_summary:
    "Actual minimum, Type-7 quartiles, median, and maximum; min/max whiskers, no fabricated outliers.",
  histogram:
    "Supply either explicit increasing finite edges or bins (2-32) for round auto edges shared by every group and covering every value; bins are [lower,upper), with the final upper edge included. Auto bins are evenly wide, but where more than three quarters of nonnegative values would share one they can widen away from zero to tell more of them apart (1-2-5 steps; seconds, minutes, hours and days for durations). The result then has spacing widening: read its counts by interval, not as equal widths.",
  histogram_2d:
    "Supply a second numeric field y and independently ordered edges and yEdges. Each cell counts X/Y pairs from the same fact, not multiplied marginal distributions.",
  density:
    "Density uses actual bin counts over all valid observations, divided by bin width. This is a histogram-derived approximation, not KDE.",
  cdf: "A histogram-derived CDF accumulates bin and underflow mass over all valid observations. Overflow is not silently normalized away.",
} satisfies Record<ExploreStatisticValue["operation"], string>;

/** Fields read from Visits, which one audience's geography limits. */
const ENTITY_FIELDS = new Set(["visit", "session", "visitor"]);

/** Keep the shared runtime schema intact; advertise the effective MCP audience. */
export function exploreHelpParams(principal: ScopePrincipal) {
  const schema = z.toJSONSchema(ExploreParamsSchema, {
    io: "input",
    // Its four kinds of rows share most statistics; writing each out would
    // not fit in one response.
    reused: "ref",
  });
  const allowed = analyticsFilterFieldsForPrincipal(principal, "explore");
  const hidden = new Set(
    ["region", "city"].filter((field) => !allowed.has(`geo.${field}`)),
  );
  function restrict(node: unknown) {
    if (!node || typeof node !== "object") return;
    const p = (
      node as {
        properties?: {
          kind?: { const?: string };
          field?: { enum?: unknown[] };
        };
      }
    ).properties;
    if (p?.kind?.const && ENTITY_FIELDS.has(p.kind.const) && p.field?.enum) {
      p.field.enum = p.field.enum.filter(
        (field) => typeof field !== "string" || !hidden.has(field),
      );
    }
    for (const child of Object.values(node)) restrict(child);
  }
  restrict(schema);
  return schema;
}

export function describeExplore(principal: ScopePrincipal) {
  const context = siteQueryContext("<site id>", "api-v1");
  const allowedFilters = analyticsFilterFieldsForPrincipal(
    principal,
    "explore",
  );
  const supported = {
    ...context,
    policy: { ...context.policy, allowedFilters },
  };
  const eventFields = EventFieldRefSchema.options[0].shape.field.options;
  const linkedVisitFields =
    EventFieldRefSchema.options[1].shape.field.options.filter(
      (field) =>
        !eventExploreProjectionDenied(supported, {
          measures: [],
          dimensions: [{ id: "field", field: { kind: "visit", field } }],
        }),
    );
  const visitNumericFields = VISIT_EXPLORE_NUMERIC_FIELDS.filter(
    (field) =>
      !visitExploreProjectionDenied(supported, {
        measures: [],
        statistics: [
          { id: "field", operation: "first", field: { kind: "visit", field } },
        ],
      }),
  );
  const eventNumericFields = !eventExploreProjectionDenied(supported, {
    measures: [],
    statistics: [
      {
        id: "field",
        operation: "first",
        field: { kind: "property", path: "/metric", valueType: "number" },
      },
    ],
  });
  return {
    sources: {
      visit: {
        grains: ["visit"],
        metrics: VISIT_EXPLORE_METRICS,
        dimensions: VISIT_EXPLORE_DIMENSIONS.filter(
          (field) =>
            !visitExploreProjectionDenied(supported, {
              measures: [],
              dimensions: [{ id: "field", field: { kind: "visit", field } }],
            }),
        ),
        numericFields: visitNumericFields,
        statisticGrains: visitNumericFields.length ? ["visit"] : [],
      },
      session: {
        grains: ["session"],
        metrics: SESSION_EXPLORE_METRICS,
        dimensions: SESSION_EXPLORE_DIMENSIONS.filter(
          (field) =>
            !entityExploreProjectionDenied(supported, {
              measures: [],
              dimensions: [{ id: "field", field: { kind: "session", field } }],
            }),
        ),
        numericFields: SESSION_EXPLORE_NUMERIC_FIELDS.filter(
          (field) =>
            !entityExploreProjectionDenied(supported, {
              measures: [
                {
                  id: "field",
                  operation: "sum",
                  field: { kind: "session", field },
                },
              ],
            }),
        ),
      },
      visitor: {
        grains: ["visitor"],
        metrics: VISITOR_EXPLORE_METRICS,
        dimensions: VISITOR_EXPLORE_DIMENSIONS.filter(
          (field) =>
            !entityExploreProjectionDenied(supported, {
              measures: [],
              dimensions: [{ id: "field", field: { kind: "visitor", field } }],
            }),
        ),
        numericFields: VISITOR_EXPLORE_NUMERIC_FIELDS.filter(
          (field) =>
            !entityExploreProjectionDenied(supported, {
              measures: [
                {
                  id: "field",
                  operation: "sum",
                  field: { kind: "visitor", field },
                },
              ],
            }),
        ),
      },
      event: {
        grains: ["event", "visit"],
        targetExamples: [
          "custom:signup",
          "system:@purchase",
          { system: true, name: "@purchase" },
        ],
        eventSources: STORED_EVENT_SOURCES,
        targetSemantics:
          "Use observed eventKey values from events.types or registered identifiers from discover(type=system_event). Registry presence does not prove any occurrences. Explore alone normalizes custom:/system: tags in eventTargets; bare untagged names select ordinary events, and a system object explicitly selects a registered system event. Other name-only MCP queries do not accept Explore's target syntax.",
        aggregates: [
          "count",
          "count_distinct",
          "count_present",
          "sum",
          "avg",
          "min",
          "max",
        ],
        countEntities: ["event", "visit", "session", "visitor"],
        statisticGrains: eventNumericFields ? ["event"] : [],
        dimensions: {
          event: eventFields,
          linkedVisit: linkedVisitFields,
          payloadScalarTypes: allowedFilters.has("event.payload")
            ? ["string", "number", "boolean"]
            : [],
        },
      },
    },
    maxDimensions: 3,
    maxMeasures: EXPLORE_MAX_STATS_AND_MEASURES,
    statistics: {
      operations:
        visitNumericFields.length || eventNumericFields ? statistics : {},
      limits: {
        measuresPlusStatistics: EXPLORE_MAX_STATS_AND_MEASURES,
        distributionsPerQuery: 1,
        maxEdges1D: EXPLORE_MAX_1D_EDGES,
        maxEdgesPerAxis2D: EXPLORE_MAX_2D_EDGES,
        maxGroupBinCellsPerPeriod: EXPLORE_MAX_DISTRIBUTION_CELLS,
      },
      parameters:
        "Use {id,operation,field,...} in statistics and measures: [] for a stats-only request. Supply fields and edges appropriate to the selected operation. IDs must be unique across dimensions, measures and statistics.",
      distributionRoles: {
        histogram: ["interval", "count"],
        density: ["interval", "value"],
        cdf: ["interval", "value"],
        histogram_2d: ["x", "y", "count", "density"],
        box_summary: ["lower", "q1", "median", "q3", "upper"],
      },
      output:
        "Each grouped row has statistics keyed by ID; scalar values also appear in measures and have a statistic column. Keep integer/decimal strings intact. Distribution bins include intervals, counts and explicit underflow/overflow; paired statistics report valid pairs and per-axis null/missing counts. Empty or unrepresentable densities are null, not zero.",
      pairedDensity:
        "2D counts are exact. Optional visual use of the returned density divides cell mass by both widths, over all valid pairs, and is marked histogram-derived.",
      coverage:
        "New statistics read authorized bounded facts, not hourly averages. Compare periods separately; do not merge rates, percentiles or box summaries across groups. Range, projection, result bytes, deadline and cells still have independent budgets.",
      errorRecovery:
        "For budget errors narrow the time range or reduce groups/bins. For invalid statistics check operand types, field scope, strictly increasing finite edges and weight signs. Validate/explain do not scan facts, estimate true volume, or guarantee execution.",
    },
    maxPageSize: 100,
    rawBudget: {
      days: 90,
      ...EXPLORE_READ_LIMITS.facts,
      sessionOrVisitorFilters: EXPLORE_READ_LIMITS.entities,
      functionFilters: EXPLORE_READ_LIMITS.relations,
      counted:
        "facts limits the events, and separately the visits, that one period reads. eventTargets counts only those events, unless the filter looks at whole sessions or visitors. Such filters have the lower sessionOrVisitorFilters; filters with functions such as sequence, window or count(PAGE) have functionFilters.",
      groups: 1000,
      fieldBytes: 512,
      deadlineMs: EVENT_EXPLORE_DEADLINE_MS,
    },
    savedFilters: principal.scopes.includes("analysis:read"),
    eventFilterFields: ["event.name", "event.key", "event.source"].filter(
      (field) => allowedFilters.has(field),
    ),
    eventPayload: allowedFilters.has("event.payload"),
    filterValidation: {
      operation: "explore",
      mode: "validate",
      notes:
        "Use query(type=explore,mode=validate) with the intended parameters and filter. process_filter validates traffic queries; its field permissions are not Explore's permissions.",
    },
    examples: {
      visitByCountry: {
        source: "visit",
        measures: [
          { id: "views", operation: "metric", metric: "views" },
          { id: "bounceRate", operation: "metric", metric: "bounceRate" },
        ],
        dimensions: [
          { id: "country", field: { kind: "visit", field: "country" } },
        ],
      },
      sessionDepthByEntryPage: {
        source: "session",
        measures: [
          { id: "sessions", operation: "metric", metric: "sessions" },
          {
            id: "depth",
            operation: "avg",
            field: { kind: "session", field: "views" },
          },
        ],
        dimensions: [
          { id: "entry", field: { kind: "session", field: "entryPage" } },
        ],
      },
      eventBySource: {
        source: "event",
        eventTargets: ["custom:signup"],
        measures: [{ id: "occurrences", operation: "count", entity: "event" }],
        dimensions: [
          { id: "origin", field: { kind: "event", field: "source" } },
        ],
      },
      ...(visitNumericFields.length
        ? {
            visitDurationMedian: {
              source: "visit",
              measures: [],
              statistics: [
                {
                  id: "durationMedian",
                  operation: "median",
                  field: { kind: "visit", field: "durationMs" },
                },
              ],
            },
          }
        : {}),
      ...(eventNumericFields
        ? {
            pairedEventDistribution: {
              source: "event",
              grain: "event",
              eventTargets: ["custom:inference"],
              measures: [],
              statistics: [
                {
                  id: "latency95",
                  operation: "percentile",
                  percentile: 0.95,
                  field: {
                    kind: "property",
                    path: "/durationMs",
                    valueType: "number",
                  },
                },
                {
                  id: "latencyByTokens",
                  operation: "histogram_2d",
                  field: {
                    kind: "property",
                    path: "/durationMs",
                    valueType: "number",
                  },
                  y: { kind: "property", path: "/tokens", valueType: "number" },
                  edges: [0, 250, 1000, 5000],
                  yEdges: [0, 500, 2000, 10000],
                },
              ],
            },
          }
        : {}),
      linkedVisits: {
        source: "event",
        grain: "visit",
        eventTargets: [{ system: true, name: "@purchase" }],
        measures: [{ id: "sessions", operation: "count", entity: "session" }],
        dimensions: [
          { id: "country", field: { kind: "visit", field: "country" } },
        ],
      },
    },
    notes: [
      "Session and Visitor sources give one row per whole Session or per Visitor of the site, assembled from its Visits and Events inside the report window. A first or last value is within that window, never a lifetime one. A row's durationMs is null when none of its Visits has a valid duration, not zero; its views, sessions and events are counts.",
      "Each Session or Visitor belongs to exactly one group, so sessions, visitors, views and bounces of these sources add up across groups. Entry context (country, browser, UTM and so on) is that of its first Visit in the window.",
      "Filters on a Session or Visitor source select whole rows: use scope auto, session (Session source only) or visitor. A narrower scope is rejected as scope_narrower_than_rows because it would leave partial rows.",
      "Visit includes visits without events; Event at visit grain counts linked visits only. Standalone events do not create visits or sessions.",
      "Scope chooses the filter's observation grain and is distinct from both source and result grain.",
      "Use only listed field shapes; aggregates are recomputed per group, so distinct counts and rates cannot be added across groups.",
      "At linked Visit grain, Event dimensions and payload projections are not valid: use Visit dimensions and visit/session/visitor counts or distinct Visit fields. At Event grain, preserve missing vs null dimension cells.",
      "Examples are parameter templates, not observed data or proof of access. Replace event targets with observed identities and check target permissions. Event source is recorded provenance, not inferred from event name or namespace.",
      "Visit bounces are qualifying sessions with exactly one Visit in the entire unfiltered report window. Grouping cannot turn a multi-visit session into a bounce; the rate divides by distinct Visit sessions in the group, and is null with no sessions. The legacy Pages entry metric instead divides entry bounces by entrances.",
      "Visit Explore reads exact Visit facts; existing Visit hourly rollups do not prove those facts are current. Event budgets apply when the plan reads Event evidence, not to proven Visit-only plans.",
      "Execute supports comparison and paged results. Keep the complete query unchanged with the returned cursor. The request time is frozen; contents may change as facts arrive.",
      "OAuth event payload projection/filtering needs analytics_detail:read and event_schema:read. Saved filters require analysis:read.",
      "System purchase/refund amounts are exact minor-unit text. Select only registered system revenue events and group by currency. Statistics on those amounts support first, last and range; do not substitute an approximate mean or FX conversion.",
      "Every statistical operand, including a weight or the second paired field, must be authorized. Event statistics require numeric payload access and Event grain, not linked Visit grain.",
      'Event statistics accept statisticRollup {by:"visitor",operation:count|sum|avg|min|max}: each visitor\'s values in a group are reduced first, then every statistic runs across visitors (e.g. a histogram of purchases per visitor). count counts non-null values; facts with no visitor become one missing observation per group.',
      "Queries exceeding bounded range, candidate or result limits fail instead of returning truncated totals.",
      "Validate/explain do not read facts and do not promise the query fits a cost budget.",
    ],
  };
}

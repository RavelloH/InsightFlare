import { STORED_EVENT_SOURCES } from "@insightflare/sdk-core/registry";
import { z } from "zod";

import {
  EVENT_EXPLORE_DEADLINE_MS,
  eventExploreProjectionDenied,
  visitExploreProjectionDenied,
} from "@/lib/edge/analytics/application/event-explore-policy";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import { analyticsFilterFieldsForPrincipal } from "@/lib/edge/analytics/contract/filter-access";
import { EventFieldRefSchema } from "@/lib/edge/analytics/contract/operations/events";
import {
  ExploreParamsSchema,
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
  VISIT_EXPLORE_NUMERIC_FIELDS,
} from "@/lib/edge/analytics/contract/operations/explore";

import type { ScopePrincipal } from "./contract";

/** Keep the shared runtime schema intact; advertise the effective MCP audience. */
export function exploreHelpParams(principal: ScopePrincipal) {
  const schema = z.toJSONSchema(ExploreParamsSchema, { io: "input" });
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
    if (p?.kind?.const === "visit" && p.field?.enum) {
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
        numericFields: VISIT_EXPLORE_NUMERIC_FIELDS.filter(
          (field) =>
            !visitExploreProjectionDenied(supported, {
              dimensions: [],
              measures: [
                {
                  id: "field",
                  operation: "sum",
                  field: { kind: "visit", field },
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
          "Use observed eventKey values from event_types or registered identifiers from discover(type=system_event). Registry presence does not prove any occurrences. Explore alone normalizes custom:/system: tags in eventTargets; bare untagged names select ordinary events, and a system object explicitly selects a registered system event. Other name-only MCP queries do not accept Explore's target syntax.",
        aggregates: ["count", "count_distinct", "sum", "avg", "min", "max"],
        countEntities: ["event", "visit", "session", "visitor"],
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
    maxMeasures: 5,
    maxPageSize: 100,
    rawBudget: {
      days: 90,
      candidateRows: 20000,
      groups: 1000,
      fieldBytes: 512,
      payloadBytes: 8 * 1024 * 1024,
      payloadNodes: 200000,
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
        "Use query(type=explore,mode=validate) with the intended parameters and filter. process_filter validates the overview operation; its field permissions are not Explore's permissions.",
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
      eventBySource: {
        source: "event",
        eventTargets: ["custom:signup"],
        measures: [{ id: "occurrences", operation: "count", entity: "event" }],
        dimensions: [
          { id: "origin", field: { kind: "event", field: "source" } },
        ],
      },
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
      "Visit includes visits without events; Event at visit grain counts linked visits only. Standalone events do not create visits or sessions.",
      "Scope chooses the filter's observation grain and is distinct from both source and result grain.",
      "Use only listed field shapes; aggregates are recomputed per group, so distinct counts and rates cannot be added across groups.",
      "At linked Visit grain, Event dimensions and payload projections are not valid: use Visit dimensions and visit/session/visitor counts or distinct Visit fields. At Event grain, preserve missing vs null dimension cells.",
      "Examples are parameter templates, not observed data or proof of access. Replace event targets with observed identities and check target permissions. Event source is recorded provenance, not inferred from event name or namespace.",
      "Visit bounces are qualifying sessions with exactly one Visit in the entire unfiltered report window. Grouping cannot turn a multi-visit session into a bounce; the rate divides by distinct Visit sessions in the group, and is null with no sessions. The legacy Pages entry metric instead divides entry bounces by entrances.",
      "Visit Explore reads exact Visit facts; existing Visit hourly rollups do not prove those facts are current. Event budgets apply when the plan reads Event evidence, not to proven Visit-only plans.",
      "Execute supports comparison and paged results. Keep the complete query unchanged with the returned cursor. The request time is frozen; contents may change as facts arrive.",
      "OAuth event payload projection/filtering needs analytics_detail:read and event_schema:read. Saved filters require analysis:read.",
      "Exact money amounts are integer minor-unit text and cannot mix currencies. Queries exceeding bounded range, candidate or result limits fail instead of returning truncated totals.",
      "Validate/explain do not read facts and do not promise the query fits a cost budget.",
    ],
  };
}

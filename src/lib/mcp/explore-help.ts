import {
  EVENT_EXPLORE_DEADLINE_MS,
  eventExploreProjectionDenied,
  visitExploreProjectionDenied,
} from "@/lib/edge/analytics/application/event-explore-policy";
import { siteQueryContext } from "@/lib/edge/analytics/contract";
import { analyticsFilterFieldsForPrincipal } from "@/lib/edge/analytics/contract/filter-access";
import { EventFieldRefSchema } from "@/lib/edge/analytics/contract/operations/events";
import {
  VISIT_EXPLORE_DIMENSIONS,
  VISIT_EXPLORE_METRICS,
  VISIT_EXPLORE_NUMERIC_FIELDS,
} from "@/lib/edge/analytics/contract/operations/explore";

import type { ScopePrincipal } from "./contract";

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
        targetExamples: ["custom:signup", "system:@purchase"],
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
    notes: [
      "Visit includes visits without events; Event at visit grain counts linked visits only. Standalone events do not create visits or sessions.",
      "Scope chooses the filter's observation grain and is distinct from both source and result grain.",
      "Use only listed field shapes; aggregates are recomputed per group, so distinct counts and rates cannot be added across groups.",
      "Visit bounces are qualifying sessions with exactly one Visit in the entire unfiltered report window. Grouping cannot turn a multi-visit session into a bounce; the rate divides by distinct Visit sessions in the group, and is null with no sessions. The legacy Pages entry metric instead divides entry bounces by entrances.",
      "Visit Explore reads exact Visit facts; existing Visit hourly rollups do not prove those facts are current. Event budgets apply when the plan reads Event evidence, not to proven Visit-only plans.",
      "Execute supports comparison and paged results. Keep the complete query unchanged with the returned cursor. The request time is frozen; contents may change as facts arrive.",
      "OAuth event payload projection/filtering needs analytics_detail:read and event_schema:read. Saved filters require analysis:read.",
      "Exact money amounts are integer minor-unit text and cannot mix currencies. Queries exceeding bounded range, candidate or result limits fail instead of returning truncated totals.",
      "Validate/explain do not read facts and do not promise the query fits a cost budget.",
    ],
  };
}

import { describeSystemEvents } from "@insightflare/sdk-core/registry";

import { AgentValidationError } from "@/lib/agent/validation/issues";
import { DATA_DEFINITIONS } from "@/lib/custom-dashboards/contract/definitions";
import { P3_PRESETS } from "@/lib/custom-dashboards/contract/visualization-v2";
import { describeCardDefinition } from "@/lib/custom-dashboards/server/card-data-capabilities";
import { eventKey } from "@/lib/edge/analytics/contract/event-identity";
import type { ExploreSource } from "@/lib/edge/analytics/contract/operations/explore";
import type { BrowserProducerState } from "@/lib/edge/sites/event-producer-selection";
import { analyticsFilterRegistry } from "@/lib/filter-contract/filter-registry";

import { analyticCatalog } from "./analytic-catalog";
import { mcpQueryExecution } from "./batch-policy";
import {
  allowedQueryTypes,
  filterFields,
  type QueryType,
  registry,
  schemas,
  type ScopePrincipal,
  type Tool,
  typeScopes,
  usesSavedGoal,
  visible,
} from "./contract";
import { describeExplore } from "./explore-help";
import { type Extra, extra, requiredScopes } from "./operations";

export const staticDiscoveryTypes = new Set<string>([
  "dimension",
  "metric",
  "filter_field",
  "capability",
  "dashboard_definition",
  "system_event",
  "visualization",
]);
type DiscoveryPaging = {
  search?: string;
  limit?: number;
  cursor?: string;
  subject?: { type: string; id?: string };
  queryType?: QueryType;
  resourceType?: string;
  insightFilters?: unknown;
  includeConfiguration?: boolean;
  source?: ExploreSource;
};
function discoveryPage<T extends { id: string }>(
  entries: readonly T[],
  input: DiscoveryPaging,
) {
  const search = input.search?.trim().toLowerCase();
  const matches = entries.filter(
    (entry) => !search || JSON.stringify(entry).toLowerCase().includes(search),
  );
  const index = input.cursor
    ? matches.findIndex((entry) => entry.id === input.cursor)
    : -1;
  if (input.cursor && index < 0) throw Error("invalid_cursor");
  const items = matches.slice(index + 1, index + 1 + (input.limit ?? 20));
  const hasMore = index + 1 + items.length < matches.length;
  return { items, hasMore, cursor: hasMore ? items.at(-1)?.id : null };
}
export function validateDiscoveryContext(type: string, input: DiscoveryPaging) {
  if (
    input.insightFilters !== undefined &&
    (type !== "resource" || input.resourceType !== "insight")
  )
    throw new AgentValidationError(
      [
        {
          path: ["insightFilters"],
          reason: "unsupported_parameter",
          suggestion:
            "Use insightFilters with type=resource and resourceType=insight.",
        },
      ],
      { topic: "resources", item: "insight" },
    );
  if (input.includeConfiguration !== undefined && type !== "system_event")
    throw Error("invalid_input");
  if (
    type === "system_event" &&
    (input.subject?.type !== "site" || !input.subject.id || input.resourceType)
  )
    throw Error("invalid_input");
  if (input.queryType && !["metric", "dimension", "capability"].includes(type))
    throw Error("invalid_input");
  if (
    input.source &&
    (input.queryType !== "explore" || !["metric", "dimension"].includes(type))
  )
    throw Error("invalid_input");
}

export function describeMcpDiscovery(
  type: string,
  principal: ScopePrincipal,
  input: DiscoveryPaging = {},
  configured?: ReadonlyMap<string, BrowserProducerState>,
) {
  validateDiscoveryContext(type, input);
  const subject = input.subject?.type;
  const eligible = allowedQueryTypes(principal).filter(
    (id) =>
      (!input.queryType || input.queryType === id) &&
      (!subject ||
        registry[id].subject === "both" ||
        registry[id].subject === subject),
  );
  const scopeMeaning = subject
    ? "Target-resolved permissions; operation-specific parameter and resource checks still apply."
    : "Connection-level scope ceiling; discover a site or team for target-specific permissions.";
  if (type === "metric" || type === "dimension") {
    const explore =
      input.queryType === "explore" &&
      input.source &&
      eligible.includes("explore")
        ? describeExplore(principal).sources
        : undefined;
    return {
      scopeMeaning,
      ...discoveryPage(
        analyticCatalog(type, principal, eligible, input.source),
        input,
      ),
      ...(explore && input.source === "event" && type === "metric"
        ? {
            measureOperations: explore.event.aggregates,
            countEntities: explore.event.countEntities,
            payloadScalarTypes: explore.event.dimensions.payloadScalarTypes,
            help: { topic: "query", item: "explore" },
          }
        : {}),
      ...(explore &&
      input.source &&
      input.source !== "event" &&
      type === "metric"
        ? {
            measureOperations: [
              "metric",
              ...(input.source === "visit" ? ["count_distinct"] : []),
              "sum",
              "avg",
              "min",
              "max",
              "count_present",
            ],
            numericFields: explore[input.source].numericFields,
            help: { topic: "query", item: "explore" },
          }
        : {}),
    };
  }
  if (type === "system_event") {
    if (!principal.scopes.includes("analytics:read")) throw Error("denied");
    const entries = describeSystemEvents().map((definition) => {
      const id = eventKey(definition.name, true);
      return {
        id,
        eventKey: id,
        name: definition.name,
        registryId: definition.id,
        kind: definition.kind,
        allowedSources: definition.allowedSources,
        schemaVersion: definition.schemaVersion,
        target: { system: true as const, name: definition.name },
        ...(configured
          ? {
              browserCollection: {
                configured: configured.get(definition.name) ?? "unknown",
              },
            }
          : {}),
        siteAvailability: "unknown" as const,
        observation: "not_checked" as const,
      };
    });
    return {
      ...discoveryPage(entries, input),
      subject: input.subject,
      availability: configured
        ? "Browser producer selection only, not effective collection, observed data, or server enablement. Use query(type=events,view=types) for observations in a time window."
        : "Registry identifiers only. Site configuration and actual delivery are not read. Use query(type=events,view=types) for observed identities in a time window.",
      help: { topic: "query", item: "explore" },
    };
  }
  if (type === "filter_field") {
    const allowed = filterFields(principal);
    return {
      ...discoveryPage(
        allowed.map((id) => {
          const field = analyticsFilterRegistry.get(
            id as Parameters<typeof analyticsFilterRegistry.get>[0],
          );
          return {
            id,
            ...(field
              ? {
                  valueKind: field.valueKind,
                  operators: [...field.operators],
                  nativeEntity: field.nativeEntity,
                  group: field.group,
                  unit: field.unit,
                  nullable: field.nullable,
                  suggestionMode: field.suggestionMode,
                }
              : {}),
            help: { topic: "filter", item: "syntax" },
          };
        }),
        input,
      ),
    };
  }
  if (type === "dashboard_definition" || type === "visualization") {
    if (!principal.scopes.includes("analysis:read")) throw Error("denied");
    const cardFields = new Set<string>(filterFields(principal));
    if (type === "dashboard_definition")
      return discoveryPage(
        Object.values(DATA_DEFINITIONS).map((entry) => ({
          ...describeCardDefinition(
            entry,
            cardFields,
            principal.kind !== "oauth" &&
              principal.scopes.includes("analytics:read"),
          ),
          help: { topic: "dashboard", item: "definitions" },
          availability:
            "static fixed definition; canvasDataRead and canvasDataReadDimensions list what this connection can read as card data; every query is still authorized",
          canvasHelp: { topic: "dashboard", item: "canvas_v2" },
        })),
        input,
      );
    return discoveryPage(
      P3_PRESETS.map((entry) => ({
        ...entry,
        configVersion: 2,
        help: { topic: "dashboard", item: "canvas_v2" },
      })),
      input,
    );
  }
  if (type === "capability") {
    return {
      scopeMeaning,
      ...(subject ? { subject, effectiveScopes: principal.scopes } : {}),
      ...discoveryPage(
        [
          ...eligible.map((id) => ({
            id,
            kind: "query",
            subject: registry[id].subject,
            requiredScopes: [
              ...new Set(typeScopes(id).flatMap(requiredScopes)),
            ],
            ...(usesSavedGoal(id)
              ? { goalIdScopes: requiredScopes("analysis:read") }
              : {}),
            execution: mcpQueryExecution(id),
            ...(id === "explore" && input.queryType === "explore"
              ? { capabilities: describeExplore(principal) }
              : {}),
            help: { topic: "query", item: id },
          })),
          ...Object.keys(schemas)
            .filter(() => !input.queryType)
            .filter((name) => visible(name as Tool, principal))
            .map((id) => ({
              id: "tool:" + id,
              kind: "tool",
              tool: id,
              requiredScopes:
                id === "get_resource"
                  ? ["analytics:read"]
                  : Object.hasOwn(extra, id)
                    ? requiredScopes(extra[id as Extra].scope)
                    : ["analytics:read"],
              help: { topic: id },
              availability:
                "Tool visible; specific resources and operations may require additional permissions.",
            })),
        ],
        input,
      ),
    };
  }
  throw Error("invalid_input");
}

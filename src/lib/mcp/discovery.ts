import { DATA_DEFINITIONS } from "@/lib/custom-dashboards/contract/definitions";
import { VISUALIZATIONS } from "@/lib/custom-dashboards/contract/visualizations";
import { describeCardDefinition } from "@/lib/custom-dashboards/server/card-data-capabilities";
import { analyticsFilterRegistry } from "@/lib/filter-contract/filter-registry";

import {
  allowedQueryTypes,
  comparisonParams,
  fields,
  filterFields,
  performanceMetric,
  registry,
  schemas,
  type ScopePrincipal,
  type Tool,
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
  "visualization",
]);
type DiscoveryPaging = {
  search?: string;
  limit?: number;
  cursor?: string;
  subject?: { type: string; id?: string };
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
export function describeMcpDiscovery(
  type: string,
  principal: ScopePrincipal,
  input: DiscoveryPaging = {},
) {
  if (type === "dimension")
    return {
      ...discoveryPage(
        fields.map((id) => ({
          id,
          help: { topic: "query", item: "breakdown" },
        })),
        input,
      ),
    };
  if (type === "metric") {
    const comparison = comparisonParams.shape.metrics.unwrap().element.options;
    const performance = performanceMetric.options;
    return {
      ...discoveryPage(
        [
          ...comparison.map((id) => ({
            id,
            category: "traffic",
            unit:
              id === "avgDurationMs"
                ? "ms"
                : id === "bounceRate"
                  ? "ratio"
                  : "count",
            help: { topic: "query", item: "comparison" },
          })),
          ...performance.map((id) => ({
            id,
            category: "performance",
            unit: id === "cls" ? "decimal" : "ms",
            help: { topic: "query", item: "performance" },
          })),
        ],
        input,
      ),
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
    if (type === "dashboard_definition")
      return discoveryPage(
        Object.values(DATA_DEFINITIONS).map((entry) => ({
          ...describeCardDefinition(entry),
          help: { topic: "dashboard", item: "definitions" },
          availability:
            "static fixed definition; check V1 mcpDataRead or V2 canvasDataRead for the execution subset and authorize every query",
          canvasHelp: { topic: "dashboard", item: "canvas_v2" },
        })),
        input,
      );
    return discoveryPage(
      Object.values(VISUALIZATIONS).map((entry) => ({
        ...entry,
        id: entry.type,
        configVersion: 1,
        help: { topic: "dashboard", item: "visualizations" },
        canvasHelp: { topic: "dashboard", item: "canvas_v2" },
      })),
      input,
    );
  }
  if (type === "capability") {
    const allowedTypes = allowedQueryTypes(principal);
    const subject = input.subject?.type;
    const eligible = allowedTypes.filter(
      (t) =>
        !subject ||
        registry[t].subject === "both" ||
        registry[t].subject === subject,
    );
    return {
      scopeMeaning: subject
        ? "Target-resolved permissions; operation-specific parameter and resource checks still apply."
        : "Connection-level scope ceiling; discover a site or team for target-specific permissions.",
      ...(subject ? { subject, effectiveScopes: principal.scopes } : {}),
      ...discoveryPage(
        [
          ...eligible.map((id) => ({
            id,
            kind: "query",
            subject: registry[id].subject,
            requiredScopes: [
              ...new Set([
                ...requiredScopes(registry[id].scope),
                ...(id === "event_field_values"
                  ? ["analytics_detail:read"]
                  : []),
              ]),
            ],
            ...(id === "explore"
              ? { capabilities: describeExplore(principal) }
              : {}),
            help: { topic: "query", item: id },
          })),
          ...Object.keys(schemas)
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

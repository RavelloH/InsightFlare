import type { QueryType } from "./contract";

export const MCP_BATCH_POLICY = {
  maxQueries: 8,
  maxWeight: 12,
  maxConcurrency: 2,
  deadlineMs: 15_000,
} as const;

const heavyQueries = new Set<QueryType>([
  "retention",
  "cross_breakdown",
  "funnel",
  "attribution",
  "attribution_paths",
  "comparison",
  "comparison_breakdown",
  "team_sites",
]);

export function mcpQueryExecution(type: QueryType) {
  if (type === "explore") return { batchSupported: false } as const;
  return {
    batchSupported: true,
    weight: mcpBatchWeight(type),
  } as const;
}

export function mcpBatchWeight(type: Exclude<QueryType, "explore">): number {
  return type === "overview" ? 1 : heavyQueries.has(type) ? 4 : 2;
}

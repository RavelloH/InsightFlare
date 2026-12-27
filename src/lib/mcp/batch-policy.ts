import { compareMode, type QueryType } from "./query-registry";

export const MCP_BATCH_POLICY = {
  maxQueries: 8,
  maxWeight: 12,
  maxConcurrency: 2,
  deadlineMs: 15_000,
} as const;

const heavyQueries = new Set<QueryType>([
  "retention",
  "traffic.cross_breakdown",
  "funnel",
  "attribution.report",
  "attribution.paths",
  "session_paths",
  "traffic.sites",
  "traffic.patterns",
]);

export function mcpQueryExecution(type: QueryType) {
  if (type === "explore") return { batchSupported: false } as const;
  return {
    batchSupported: true,
    weight: mcpBatchWeight(type),
    ...(compareMode(type)
      ? { weightWithCompareTo: mcpBatchWeight(type, true) }
      : {}),
  } as const;
}

export function mcpBatchWeight(type: QueryType, compare = false): number {
  const weight =
    type === "traffic.summary" ? 1 : heavyQueries.has(type) ? 4 : 2;
  if (!compare) return weight;
  return compareMode(type) === "separate" ? 2 * weight : 4;
}

import { z } from "zod";

import type { AgentIssue } from "@/lib/agent/validation/issues";

/**
 * What the query tool can answer. A key is the `type` of a query and, after a
 * dot, its `view`; the first view of a type is its default. `compare` says how
 * a query answers with compareTo: with an operation of its own, or by running
 * once for each range.
 */
export const registry = {
  "traffic.summary": {
    operation: "overview",
    subject: "both",
    scope: "analytics:read",
    compare: "comparison",
  },
  "traffic.timeseries": {
    operation: "trend",
    subject: "both",
    scope: "analytics:read",
    compare: "comparison",
  },
  "traffic.breakdown": {
    operation: "dimension",
    subject: "both",
    scope: "analytics:read",
    compare: "comparison-breakdown",
  },
  "traffic.cross_breakdown": {
    operation: "cross-dimension",
    subject: "site",
    scope: "analytics:read",
  },
  "traffic.pages": {
    operation: "pages",
    subject: "site",
    scope: "analytics:read",
    compare: "comparison-breakdown",
  },
  "traffic.referrers": {
    operation: "referrers",
    subject: "site",
    scope: "analytics:read",
    compare: "comparison-breakdown",
  },
  "traffic.channels": {
    operation: "channels",
    subject: "site",
    scope: "analytics:read",
    compare: "comparison-breakdown",
  },
  "traffic.patterns": {
    operation: "traffic-patterns",
    subject: "site",
    scope: "analytics:read",
  },
  "traffic.sites": {
    operation: "team-sites",
    subject: "team",
    scope: "analytics:read",
  },
  "events.summary": {
    operation: "event-summary",
    subject: "site",
    scope: "analytics:read",
  },
  "events.timeseries": {
    operation: "event-trend",
    subject: "site",
    scope: "analytics:read",
  },
  "events.types": {
    operation: "event-types",
    subject: "site",
    scope: "analytics:read",
  },
  "events.detail": {
    operation: "event-type-detail",
    subject: "site",
    scope: "analytics:read",
  },
  "events.fields": {
    operation: "event-fields",
    subject: "site",
    scope: "event_schema:read",
  },
  "events.field_values": {
    operation: "event-field-values",
    subject: "site",
    scope: "event_schema:read",
  },
  "performance.summary": {
    operation: "performance",
    subject: "site",
    scope: "analytics:read",
  },
  "performance.timeseries": {
    operation: "performance",
    subject: "site",
    scope: "analytics:read",
  },
  "performance.breakdown": {
    operation: "performance",
    subject: "site",
    scope: "analytics:read",
  },
  "revenue.summary": {
    operation: "revenue-report",
    subject: "site",
    scope: "analytics:read",
    compare: "separate",
  },
  "revenue.timeseries": {
    operation: "revenue-report",
    subject: "site",
    scope: "analytics:read",
    compare: "separate",
  },
  "revenue.breakdown": {
    operation: "revenue-currency-breakdown",
    subject: "site",
    scope: "analytics:read",
    compare: "separate",
  },
  "goal.summary": {
    operation: "goal-summary",
    subject: "site",
    scope: "analytics:read",
    compare: "separate",
  },
  "goal.timeseries": {
    operation: "goal-timeseries",
    subject: "site",
    scope: "analytics:read",
  },
  "attribution.report": {
    operation: "attribution-report",
    subject: "site",
    scope: "analytics:read",
    compare: "separate",
  },
  "attribution.paths": {
    operation: "attribution-paths",
    subject: "site",
    scope: "analytics:read",
  },
  session_paths: {
    operation: "session-paths",
    subject: "site",
    scope: "analytics:read",
    compare: "separate",
  },
  funnel: {
    operation: "funnel-analysis",
    subject: "site",
    scope: "analysis:read",
  },
  retention: {
    operation: "retention",
    subject: "site",
    scope: "analytics:read",
  },
  realtime: { operation: "realtime", subject: "site", scope: "analytics:read" },
  "realtime.events": {
    operation: "realtime",
    subject: "site",
    scope: "analytics_detail:read",
  },
  "realtime.visitors": {
    operation: "realtime",
    subject: "site",
    scope: "journey:read",
  },
  "realtime.sessions": {
    operation: "realtime",
    subject: "site",
    scope: "journey:read",
  },
  explore: { operation: "explore", subject: "site", scope: "analytics:read" },
  filter_values: {
    operation: "filter-values",
    subject: "site",
    scope: "analytics:read",
  },
} as const;

/** A type and its view, such as `traffic.pages`, or a type without views. */
export type QueryType = keyof typeof registry;
type TopicOf<T extends string> = T extends `${infer Topic}.${string}`
  ? Topic
  : T;
type ViewOf<T extends string> = T extends `${string}.${infer View}`
  ? View
  : never;
export type QueryTopic = TopicOf<QueryType>;
export type QueryView = ViewOf<QueryType>;
export type ComparableQueryType = {
  [K in QueryType]: (typeof registry)[K] extends { compare: string }
    ? K
    : never;
}[QueryType];

const keys = Object.keys(registry) as QueryType[];
/** The views of each type, the default one first. */
export const queryViews = {} as Record<QueryTopic, QueryView[]>;
for (const key of keys) {
  const [topic, view] = key.split(".") as [QueryTopic, QueryView?];
  (queryViews[topic] ??= []).push(...(view ? [view] : []));
}
export const compareMode = (type: QueryType) => {
  const entry = registry[type];
  return "compare" in entry ? entry.compare : undefined;
};
export const isComparable = (type: QueryType): type is ComparableQueryType =>
  compareMode(type) !== undefined;

// Clients may keep the tool list of an earlier version, so a name from before
// 0.9 is answered with the one that replaced it.
const renamed: Record<string, string> = {
  overview: "type=traffic, view=summary",
  timeseries: "type=traffic, view=timeseries",
  breakdown: "type=traffic, view=breakdown",
  cross_breakdown: "type=traffic, view=cross_breakdown",
  pages: "type=traffic, view=pages",
  referrers: "type=traffic, view=referrers",
  channels: "type=traffic, view=channels",
  team_sites: "type=traffic, view=sites",
  comparison: "type=traffic, view=summary or timeseries, with compareTo",
  comparison_breakdown: "type=traffic, view=breakdown, with compareTo",
  event_trend: "type=events, view=timeseries",
  event_types: "type=events, view=types",
  event_detail: "type=events, view=detail",
  event_fields: "type=events, view=fields",
  event_field_values: "type=events, view=field_values",
  performance_breakdown: "type=performance, view=breakdown",
  goal_summary: "type=goal, view=summary",
  goal_timeseries: "type=goal, view=timeseries",
  attribution_paths: "type=attribution, view=paths",
};
/** Compiler-authored text only: nothing of an unknown name is repeated. */
export const renamedQuery = (name: unknown) =>
  typeof name === "string" && Object.hasOwn(renamed, name)
    ? `This name was replaced. Use ${renamed[name]}.`
    : undefined;
const error = ({ input }: { input?: unknown }) => renamedQuery(input);

export const queryTopics = z.enum(
  Object.keys(queryViews) as [QueryTopic, ...QueryTopic[]],
  { error },
);
export const queryViewNames = z.enum([
  ...new Set(Object.values(queryViews).flat()),
] as [QueryView, ...QueryView[]]);
export const queryTypes = z.enum(keys as [QueryType, ...QueryType[]], {
  error,
});

/** The key of a query, or what is wrong with its view. */
export function queryTypeOf(query: {
  readonly type: QueryTopic;
  readonly view?: string;
}): { type: QueryType } | { issue: AgentIssue } {
  const views: readonly string[] = queryViews[query.type];
  if (query.view === undefined && Object.hasOwn(registry, query.type))
    return { type: query.type as QueryType };
  const view = query.view ?? views[0]!;
  return views.includes(view)
    ? { type: `${query.type}.${view}` as QueryType }
    : {
        issue: {
          path: ["view"],
          reason: "invalid_view",
          suggestion: views.length
            ? `Views of ${query.type}: ${views.join(", ")}.`
            : `${query.type} has no views; omit view.`,
        },
      };
}

/** The same for arguments that have not been checked. */
export function readQueryType(value: unknown): QueryType | undefined {
  const { type, view } = (value ?? {}) as { type?: unknown; view?: unknown };
  const topic = queryTopics.safeParse(type);
  if (!topic.success || (view !== undefined && typeof view !== "string"))
    return undefined;
  const result = queryTypeOf({ type: topic.data, view });
  return "type" in result ? result.type : undefined;
}

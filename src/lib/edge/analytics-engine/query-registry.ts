import { AsyncLocalStorage } from "node:async_hooks";

import type { QueryOperation } from "@/lib/edge/analytics/contract";

import type { SafeFilterShape } from "./filter-shape";

/**
 * Explicit, code-owned logical query families. Each entry is tied to a
 * canonical provider operation, never to a request tag or SQL string.
 * Template changes remain versioned by the source module and git SHA.
 */
const PROVIDER_OPERATIONS = [
  "overview",
  "trend",
  "team-sites",
  "comparison",
  "comparison-breakdown",
  "dimension",
  "cross-dimension",
  "share-trend",
  "radar",
  "pages",
  "pages-dashboard",
  "referrers",
  "channels",
  "filter-values",
  "retention",
  "geo-points",
  "performance",
  "realtime",
  "event-summary",
  "revenue-report",
  "revenue-breakdown",
  "revenue-distribution",
  "revenue-orders",
  "attribution-report",
  "attribution-paths",
  "session-paths",
  "traffic-patterns",
  "event-trend",
  "event-types",
  "event-type-detail",
  "event-fields",
  "event-field-values",
  "event-context",
  "event-records",
  "visitor-events",
  "visitor-sessions",
  "session-events",
  "event-record-detail",
  "journey-event-detail",
  "visitors",
  "visitor-detail",
  "sessions",
  "session-detail",
  "funnel-analysis",
  "goal-summary",
  "goal-timeseries",
  "team-dashboard",
  "explore",
] as const satisfies readonly QueryOperation[];

const PROVIDER_TEMPLATE_OWNERS: Partial<Record<QueryOperation, string>> = {
  overview: "src/lib/edge/analytics/providers/d1/operations/overview-reader.ts",
  trend: "src/lib/edge/analytics/providers/d1/operations/overview-reader.ts",
  pages: "src/lib/edge/analytics/providers/d1/internal/pages.ts",
  "filter-values":
    "src/lib/edge/analytics/providers/d1/operations/site-filter-values.ts",
  performance:
    "src/lib/edge/analytics/providers/d1/operations/site-performance.ts",
  dimension: "src/lib/edge/analytics/providers/d1/operations/site-breakdown.ts",
  "event-summary":
    "src/lib/edge/analytics/providers/d1/operations/site-events.ts",
  "event-type-detail": "src/lib/edge/analytics/composition/d1/events.ts",
  "team-dashboard":
    "src/lib/edge/analytics/providers/d1/operations/team-dashboard.ts",
};

/** Approved SQL execution sites; each ID maps to one real source template.
 * No SQL hash, tag, URL or request-derived component is ever accepted.
 */
const STATIC_SQL_TEMPLATES = [
  {
    id: "analytics.dimension.batch",
    ownerModule: "src/lib/edge/analytics/providers/d1/internal/dimensions.ts",
    variants: ["raw.filtered"],
  },
  {
    id: "analytics.overview.raw.summary",
    ownerModule: "src/lib/edge/analytics/providers/d1/internal/overview.ts",
    variants: ["raw.filtered", "raw.unfiltered"],
  },
  {
    id: "analytics.overview.raw.summary_trend",
    ownerModule: "src/lib/edge/analytics/providers/d1/internal/overview.ts",
    variants: ["raw.filtered", "raw.unfiltered"],
  },
  {
    id: "analytics.trend.raw.series",
    ownerModule: "src/lib/edge/analytics/providers/d1/internal/overview.ts",
    variants: ["raw.filtered", "raw.unfiltered"],
  },
  {
    id: "analytics.team-sites.raw.latest_activity",
    ownerModule: "src/lib/edge/analytics/providers/d1/internal/team.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "analytics.overview.raw.latest_activity",
    ownerModule: "src/lib/edge/analytics/providers/d1/internal/overview.ts",
    variants: ["raw.filtered", "raw.unfiltered"],
  },
  {
    id: "analytics.rollup.aggregation_state",
    ownerModule:
      "src/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries.ts",
    variants: ["rollup"],
  },
  {
    id: "analytics.rollup.visit_details",
    ownerModule:
      "src/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "analytics.rollup.hourly_rows",
    ownerModule:
      "src/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries.ts",
    variants: ["rollup"],
  },
  {
    id: "analytics.rollup.trend_visit_details",
    ownerModule:
      "src/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "auth.api_keys.lookup_by_id",
    ownerModule: "src/lib/edge/auth/api-key-store.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "auth.api_keys.lookup_by_prefix",
    ownerModule: "src/lib/edge/auth/api-key-store.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "ingest.site_identities.lookup",
    ownerModule: "src/lib/edge/ingest/flush-types.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "ingest.site_identities.insert",
    ownerModule: "src/lib/edge/ingest/flush-types.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "ingest.dictionary.name.upsert",
    ownerModule: "src/lib/edge/ingest/custom-event-flush.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "ingest.dictionary.name.lookup",
    ownerModule: "src/lib/edge/ingest/custom-event-flush.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "ingest.dictionary.key.upsert",
    ownerModule: "src/lib/edge/ingest/custom-event-flush.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "ingest.dictionary.key.lookup",
    ownerModule: "src/lib/edge/ingest/custom-event-flush.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "ingest.dictionary.path.upsert",
    ownerModule: "src/lib/edge/ingest/custom-event-flush.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "ingest.dictionary.path.lookup",
    ownerModule: "src/lib/edge/ingest/custom-event-flush.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "ingest.visits.confirm_persisted",
    ownerModule: "src/lib/edge/ingest/custom-event-flush.ts",
    variants: ["raw.unfiltered"],
  },
  {
    id: "ingest.custom_events.confirm_persisted",
    ownerModule: "src/lib/edge/ingest/custom-event-flush.ts",
    variants: ["raw.unfiltered"],
  },
] as const;

/**
 * Statements that take their name from the `tag` in their source. A tag counts
 * only if it is listed here, so nothing else can become a persisted name.
 *
 * Access statements find out who is asking and what they may read. Nearly every
 * call sends some, each a round trip to the primary database.
 */
const ACCESS_STATEMENTS = {
  "src/lib/edge/system-config.ts": ["system.configs.first"],
  "src/lib/edge/auth": [
    "auth.api_keys.mark_used",
    "auth.session.user",
    "auth.sites.all",
    "auth.sites.first",
    "auth.teams.first",
  ],
  "src/lib/edge/admin": [
    "admin.sites.first",
    "admin.team_members.first",
    "admin.teams.first",
    "admin.users.first",
  ],
  "src/lib/hono/middleware/site.ts": ["hono.sites.first"],
  "src/lib/oauth": [
    "oauth.v2.authenticate",
    "oauth.v2.resolve",
    "oauth.v2.resolve_whole_team",
    "oauth.v2.system",
    "oauth.v2.touch",
  ],
  "src/lib/mcp/analytics.ts": ["mcp.sites.all", "mcp.sites.first"],
  "src/lib/api-v1/application/core-dispatcher.ts": ["api-v1.access.sites"],
  "src/lib/custom-dashboards/server/resource-service.ts": [
    "dashboards.access.sites",
  ],
} as const;

/** Statements on what is saved: sites, definitions, dashboards and the like. */
const RESOURCE_STATEMENTS = {
  "src/lib/oauth/grant-access.ts": [
    "oauth.v2.discover.sites",
    "oauth.v2.discover.teams",
  ],
  "src/lib/mcp": [
    "annotations.list",
    "mcp.analysis_definitions.all",
    "mcp.discover.sites",
    "mcp.notification_messages.delivery",
    "mcp.notification_rules.all",
    "mcp.notification_rules.first",
    "mcp.saved_filters.all",
    "mcp.saved_filters.delete",
    "mcp.saved_filters.first",
    "mcp.saved_filters.insert",
    "mcp.saved_filters.update",
    "mcp.scheduled_task_runs.all",
    "mcp.scheduled_task_runs.first",
    "mcp.scheduled_task_runs.summary",
    "mcp.site_create.insert",
    "mcp.site_create.verify",
    "mcp.site_create.version",
    "mcp.site_read.version",
  ],
  "src/lib/api-v1": [
    "api-v1.analysis_definitions.all",
    "api-v1.analysis_definitions.first",
    "api-v1.saved_filters.all",
    "api-v1.saved_filters.first",
    "api-v1.sites.all",
    "api-v1.sites.first",
    "api-v1.teams.first",
    "api_v1.funnels.archive",
    "api_v1.funnels.insert",
    "api_v1.funnels.update",
    "api_v1.goals.archive",
    "api_v1.goals.insert",
    "api_v1.goals.update",
    "api_v1.projects.update",
    "api_v1.sites.update",
    "api_v1.sites.update_sharing",
    "projects.list",
  ],
  "src/lib/edge/sites/annotations-store.ts": [
    "annotations.create",
    "annotations.delete",
    "annotations.get",
    "annotations.update",
  ],
  "src/lib/custom-dashboards/server": [
    "dashboards.all",
    "dashboards.delete",
    "dashboards.first",
    "dashboards.insert",
    "dashboards.sources.definitions",
    "dashboards.sources.sites",
    "dashboards.update",
  ],
  "src/lib/resources/mutation/receipts.ts": [
    "resource_receipts.finish",
    "resource_receipts.first",
    "resource_receipts.insert",
  ],
  "src/lib/edge/insights/insight-store.ts": [
    "insights.changes.list",
    "insights.feed.sites",
    "insights.get",
    "insights.goal_names",
    "insights.handle",
    "insights.handle.count",
    "insights.handle.same",
    "insights.list",
  ],
  "src/lib/edge/performance-report/tasks.ts": [
    "scheduled_tasks.performance_report.summary",
  ],
} as const;

const TAGGED_STATEMENTS = [ACCESS_STATEMENTS, RESOURCE_STATEMENTS].flatMap(
  (statements) =>
    Object.entries(statements).flatMap(([ownerModule, ids]) =>
      ids.map((id: string) => ({ id, ownerModule })),
    ),
);
const TAGGED_QUERY_IDS: ReadonlySet<string> = new Set(
  TAGGED_STATEMENTS.map(({ id }) => id),
);
const ACCESS_QUERY_IDS: ReadonlySet<string> = new Set([
  "auth.api_keys.lookup_by_id",
  "auth.api_keys.lookup_by_prefix",
  ...Object.values(ACCESS_STATEMENTS).flat(),
]);

/**
 * How much a query says about the call that sends it, the lowest number the
 * most: reports, then what is saved, then access checks. An unnamed query can
 * be anything, so it ranks with the reports and nothing hides it.
 */
export function queryRank(id: string): 0 | 1 | 2 {
  if (ACCESS_QUERY_IDS.has(id)) return 2;
  return TAGGED_QUERY_IDS.has(id) ? 1 : 0;
}

export type StaticSqlTemplateId = (typeof STATIC_SQL_TEMPLATES)[number]["id"];

const SUBQUERY_TEMPLATES = [
  "event_type_detail.overview",
  "event_type_detail.trend",
  "event_type_detail.context_cards",
  "event_type_context",
] as const;

export const QUERY_VARIANTS = [
  "unknown",
  "raw.filtered",
  "raw.unfiltered",
  "rollup",
  "batch",
] as const;
export type QueryVariant = (typeof QUERY_VARIANTS)[number];
export const UNKNOWN_QUERY_ID = "unknown_d1" as const;

export type TrustedQueryIdentity = {
  readonly id: string;
  readonly variant: QueryVariant;
};

/** Small immutable registry; only literal code-owned IDs can be persisted. */
export const QUERY_REGISTRY: ReadonlyMap<
  string,
  {
    readonly id: string;
    readonly family: "analytics" | "auth" | "ingest";
    readonly ownerModule: string;
    readonly baseSqlTemplateRef: string;
    readonly variants: readonly QueryVariant[];
    readonly revision: 1;
    readonly granularity:
      "provider-family" | "query-operation" | "sql-template";
  }
> = new Map(
  [
    ...PROVIDER_OPERATIONS.map((operation) => ({
      id: `analytics.${operation}`,
      ownerModule:
        PROVIDER_TEMPLATE_OWNERS[operation] ??
        "src/lib/edge/analytics/providers/d1",
      granularity: "provider-family" as const,
      variants: QUERY_VARIANTS as readonly QueryVariant[],
    })),
    ...SUBQUERY_TEMPLATES.map((name) => ({
      id: `analytics.${name}`,
      ownerModule: "src/lib/edge/analytics/composition/d1/events.ts",
      granularity: "query-operation" as const,
      variants: QUERY_VARIANTS as readonly QueryVariant[],
    })),
    ...STATIC_SQL_TEMPLATES.map((template) => ({
      ...template,
      granularity: "sql-template" as const,
      variants: template.variants as readonly QueryVariant[],
    })),
    ...TAGGED_STATEMENTS.map((statement) => ({
      ...statement,
      granularity: "query-operation" as const,
      variants: ["raw.unfiltered"] as readonly QueryVariant[],
    })),
    {
      id: "ingest.flush.visits",
      ownerModule: "src/lib/edge/ingest/flush.ts",
      granularity: "provider-family" as const,
      variants: ["batch"] as readonly QueryVariant[],
    },
    {
      id: "ingest.flush.custom_events",
      ownerModule: "src/lib/edge/ingest/custom-event-flush.ts",
      granularity: "provider-family" as const,
      variants: ["batch"] as readonly QueryVariant[],
    },
  ].map(
    ({ id, ownerModule, granularity, variants }) =>
      [
        id,
        Object.freeze({
          id,
          family: (id.startsWith("auth.")
            ? "auth"
            : id.startsWith("ingest.")
              ? "ingest"
              : "analytics") as "analytics" | "auth" | "ingest",
          ownerModule,
          baseSqlTemplateRef: ownerModule,
          variants,
          revision: 1 as const,
          granularity,
        }),
      ] as const,
  ),
);

export function runWithRegisteredSubquery<T>(
  operation: string,
  action: () => T,
): T {
  // No arbitrary tag is accepted. Unknown wrappers retain their parent.
  const id = `analytics.${operation}`;
  if (!SUBQUERY_TEMPLATES.some((name) => `analytics.${name}` === id))
    return action();
  const parent = context.getStore();
  return context.run(
    {
      identity: verifiedQueryIdentity({
        id,
        variant: parent?.identity.variant ?? "unknown",
      }),
      ...(parent?.filter ? { filter: parent.filter } : {}),
    },
    action,
  );
}

export function runWithStaticSqlTemplate<T>(
  identity: {
    readonly id: StaticSqlTemplateId;
    readonly variant: QueryVariant;
  },
  action: () => T,
): T {
  // The declared ID must be a static template and its variant must be allowed.
  const entry = QUERY_REGISTRY.get(identity.id);
  if (
    entry?.granularity !== "sql-template" ||
    !entry.variants.includes(identity.variant)
  )
    return action();
  const parent = context.getStore();
  return context.run(
    {
      identity: { id: identity.id, variant: identity.variant },
      ...(parent?.filter ? { filter: parent.filter } : {}),
    },
    action,
  );
}

export function registeredProviderQuery(operation: QueryOperation): string {
  const id = `analytics.${operation}`;
  return QUERY_REGISTRY.has(id) ? id : UNKNOWN_QUERY_ID;
}
export function verifiedQueryIdentity(
  identity: TrustedQueryIdentity | undefined,
): TrustedQueryIdentity {
  if (
    !identity ||
    !QUERY_REGISTRY.get(identity.id)?.variants.includes(identity.variant)
  )
    return { id: UNKNOWN_QUERY_ID, variant: "unknown" };
  return identity;
}
type QueryState = { identity: TrustedQueryIdentity; filter?: SafeFilterShape };
const context = new AsyncLocalStorage<QueryState | undefined>();

export function runWithQueryIdentity<T>(
  identity: TrustedQueryIdentity,
  action: () => T,
): T {
  return context.run({ identity: verifiedQueryIdentity(identity) }, action);
}
export function setCurrentQueryVariant(variant: QueryVariant): void {
  const state = context.getStore();
  if (state && QUERY_VARIANTS.includes(variant))
    state.identity = verifiedQueryIdentity({ ...state.identity, variant });
}
export function setCurrentQueryFilterShape(filter: SafeFilterShape): void {
  const state = context.getStore();
  if (state) state.filter = filter;
}
export function currentQueryFilterShape(): SafeFilterShape | undefined {
  return context.getStore()?.filter;
}
export function currentQueryIdentity(): TrustedQueryIdentity {
  return verifiedQueryIdentity(context.getStore()?.identity);
}

/** The identity of a statement about to be prepared. A report names all that it
 * reads, and only without one does the tag of the statement count. */
export function preparedQueryIdentity(tag?: string): TrustedQueryIdentity {
  const identity = currentQueryIdentity();
  return identity.id === UNKNOWN_QUERY_ID &&
    tag !== undefined &&
    TAGGED_QUERY_IDS.has(tag)
    ? { id: tag, variant: "raw.unfiltered" }
    : identity;
}

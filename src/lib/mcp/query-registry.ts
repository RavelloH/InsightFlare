import { z } from "zod";

export const registry = {
  team_sites: {
    operation: "team-sites",
    subject: "team",
    scope: "analytics:read",
  },
  comparison: {
    operation: "comparison",
    subject: "both",
    scope: "analytics:read",
  },
  comparison_breakdown: {
    operation: "comparison-breakdown",
    subject: "site",
    scope: "analytics:read",
  },
  performance_breakdown: {
    operation: "performance",
    subject: "site",
    scope: "analytics:read",
  },
  overview: { operation: "overview", subject: "both", scope: "analytics:read" },
  timeseries: { operation: "trend", subject: "both", scope: "analytics:read" },
  pages: { operation: "pages", subject: "site", scope: "analytics:read" },
  referrers: {
    operation: "referrers",
    subject: "site",
    scope: "analytics:read",
  },
  filter_values: {
    operation: "filter-values",
    subject: "site",
    scope: "analytics:read",
  },
  explore: { operation: "explore", subject: "site", scope: "analytics:read" },
  event_trend: {
    operation: "event-trend",
    subject: "site",
    scope: "analytics:read",
  },
  event_detail: {
    operation: "event-type-detail",
    subject: "site",
    scope: "analytics:read",
  },
  event_types: {
    operation: "event-types",
    subject: "site",
    scope: "analytics:read",
  },
  event_fields: {
    operation: "event-fields",
    subject: "site",
    scope: "event_schema:read",
  },
  event_field_values: {
    operation: "event-field-values",
    subject: "site",
    scope: "event_schema:read",
  },
  realtime: { operation: "realtime", subject: "site", scope: "analytics:read" },
  goal_summary: {
    operation: "goal-summary",
    subject: "site",
    scope: "analysis:read",
  },
  goal_timeseries: {
    operation: "goal-timeseries",
    subject: "site",
    scope: "analysis:read",
  },
  funnel: {
    operation: "funnel-analysis",
    subject: "site",
    scope: "analysis:read",
  },
  attribution: {
    operation: "attribution-report",
    subject: "site",
    scope: "analytics:read",
  },
  attribution_paths: {
    operation: "attribution-paths",
    subject: "site",
    scope: "analytics:read",
  },
  channels: { operation: "channels", subject: "site", scope: "analytics:read" },
  retention: {
    operation: "retention",
    subject: "site",
    scope: "analytics:read",
  },
  performance: {
    operation: "performance",
    subject: "site",
    scope: "analytics:read",
  },
  events: {
    operation: "event-summary",
    subject: "site",
    scope: "analytics:read",
  },
  breakdown: {
    operation: "dimension",
    subject: "both",
    scope: "analytics:read",
  },
  cross_breakdown: {
    operation: "cross-dimension",
    subject: "site",
    scope: "analytics:read",
  },
} as const;
export const queryTypes = z.enum(
  Object.keys(registry) as [
    keyof typeof registry,
    ...(keyof typeof registry)[],
  ],
);

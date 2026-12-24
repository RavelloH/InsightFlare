import type { QueryType } from "@/lib/mcp/analytics";

type QueryGuide = {
  summary: string;
  params: Record<string, unknown>;
  notes: string[];
};
const guide = (
  summary: string,
  params: Record<string, unknown> = {},
  ...notes: string[]
): QueryGuide => ({ summary, params, notes });
const reference = { kind: "preset", preset: "last_month", timeZone: "UTC" };
export const queryGuides = {
  overview: guide(
    "Summarize aggregate traffic in the selected range.",
    {},
    "Views are page views; visitors and sessions are distinct within the selected scope. Duration totals use milliseconds. Read result metadata for the effective range and precision; do not sum distinct counts over buckets.",
  ),
  timeseries: guide(
    "Inspect traffic trends over time.",
    { interval: "day" },
    "Choose an interval appropriate for the range. Distinct visitor/session counts per bucket are not additive.",
  ),
  team_sites: guide(
    "Compare member sites of an authorized team.",
    { limit: 20 },
    "Trends are omitted unless interval is explicitly provided. Team totals sum site-level distinct counts rather than deduplicating across sites.",
  ),
  comparison: guide(
    "Compare selected metrics across two ranges or cohorts.",
    { reference, metrics: ["views", "visitors"] },
    "Omit referenceFilter to reuse the current filter; null selects an unfiltered reference. Report both ranges, time zones and filters.",
  ),
  comparison_breakdown: guide(
    "Inspect how a dimension contributes to a change between cohorts or periods.",
    { reference, dimension: "geo.country", metrics: ["views"] },
    "Only views, sessions and visitors are supported; rows contain the selected counts. For ratios or other metrics use comparison with a segment filter or Explore. Follow pagination and do not add distinct counts.",
  ),
  performance_breakdown: guide(
    "Break down web performance by country.",
    { dimension: "geo.country", metric: "lcp" },
    "CLS is dimensionless; LCP, INP, TTFB and FCP are timings. Report only supported statistics and units.",
  ),
  pages: guide(
    "List page-level traffic and engagement.",
    { limit: 20 },
    "Reuse the same filters and time range for continuation. Do not sum unique visitors across pages.",
  ),
  referrers: guide(
    "Find external referrer contributions and search sources.",
    { sort: "views", direction: "desc", limit: 20 },
    "Discover traffic channels separately when channel attribution is needed.",
  ),
  filter_values: guide(
    "Find candidate values for a supported filter field.",
    { field: "geo.country", limit: 20 },
    "Use discovered values as candidates, not a complete enumeration unless pagination finishes.",
  ),
  explore: guide(
    "Explore Visit, Event, Session or Visitor rows with explicit dimensions, measures and result grain.",
    {
      source: "visit",
      measures: [{ id: "views", operation: "metric", metric: "views" }],
    },
    "Read the permission-aware capabilities and schema first. Source, result grain and filter scope are distinct. Event targets must be discovered, not invented. Use query directly; Explore is not batch eligible.",
    "Visit counts include visits without events. Event at visit grain includes linked visits only. Never sum distinct counts or rates across groups.",
  ),
  event_trend: guide(
    "Inspect event occurrence trends.",
    { interval: "day" },
    "Event occurrences are not equivalent to page views, visitors or conversions.",
  ),
  event_detail: guide(
    "Analyze one observed event name.",
    { eventName: "<event name>", interval: "day" },
    "Discover event_types first. Use event_fields for attribute structure and event_field_values for permitted aggregate values.",
  ),
  event_types: guide(
    "Discover event names observed in the selected time range.",
    { limit: 20 },
    "Absence in one window does not establish that an event is never emitted.",
  ),
  event_fields: guide(
    "Inspect available event attribute paths and types.",
    { eventName: "<event name>", limit: 20 },
    "Requires event schema access; names and types do not imply access to values.",
  ),
  event_field_values: guide(
    "Inspect permitted aggregated values of a typed event attribute.",
    {
      eventName: "<event name>",
      fieldPath: "<field path>",
      fieldValueType: "string",
      limit: 20,
    },
    "Use event_fields to obtain the actual path and type. Requires event schema and detail permissions; do not infer individual identity.",
  ),
  realtime: guide(
    "Inspect current site activity.",
    {},
    "Realtime is not a historical totals query. Report the actual window from the response.",
  ),
  goal_summary: guide(
    "Summarize conversion performance for an existing goal.",
    { goalId: "<goal id>" },
    "Discover goal definitions and their filters first; report the actual conversion basis.",
  ),
  goal_timeseries: guide(
    "Inspect an existing goal's conversion trend.",
    { goalId: "<goal id>", interval: "day" },
    "Keep the goal definition and conversion basis consistent when comparing buckets.",
  ),
  funnel: guide(
    "Analyze ordered conversion steps for an existing funnel.",
    { funnelId: "<funnel id>" },
    "Read the funnel definition for steps, matching rules and conversion window before interpreting drop-off.",
  ),
  attribution: guide(
    "Credit conversions to the traffic sources, landing pages, countries or devices of the sessions before them.",
    {
      conversion: {
        kind: "filter",
        expression: 'event.name eq "signup"',
      },
      dimension: "channel",
      models: ["last_non_direct", "first"],
    },
    "A conversion is a purchase, event, page, goal or an unsaved condition in filter DSL. Do not create a goal only to analyze it.",
    "Every model hands out each conversion once. Credit that moves between sources is not a new conversion, and credit does not prove a cause.",
  ),
  attribution_paths: guide(
    "List the sessions that led to conversions, in order, with their number and the time they took.",
    { conversion: { kind: "purchase" }, dimension: "channel" },
    "Use the conversion, counting and lookback of the attribution query to compare both. Paths do not depend on a model.",
  ),
  channels: guide(
    "Inspect traffic channel distribution.",
    { limit: 20 },
    "Channel classification is not a causal attribution model.",
  ),
  retention: guide(
    "Inspect return behavior across cohorts.",
    { granularity: "week" },
    "Distinguish incomplete recent cohorts from observed zero retention; use returned cohort boundaries.",
  ),
  performance: guide(
    "Inspect site web performance (Web Vitals: TTFB, FCP, LCP, CLS, INP) summary or trend.",
    { mode: "summary" },
    "Use timeseries mode for changes over time. Compare the same metric, unit and statistic.",
  ),
  events: guide(
    "Summarize event activity for the site.",
    {},
    "Use event_types and event_detail for event-specific investigations.",
  ),
  breakdown: guide(
    "Group traffic by a supported dimension.",
    { dimension: "geo.country", limit: 20 },
    "Discover supported dimensions; unique counts are not additive across groups.",
  ),
  cross_breakdown: guide(
    "Inspect combinations of two dimensions.",
    {
      primaryDimension: "geo.country",
      secondaryDimension: "client.browser",
      primaryLimit: 10,
      secondaryLimit: 5,
    },
    "Use distinct dimensions and bounded limits. Truncation does not mean omitted combinations are zero.",
  ),
} satisfies Record<QueryType, QueryGuide>;

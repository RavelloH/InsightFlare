import type { QueryType } from "@/lib/mcp/analytics";

type QueryGuide = {
  summary: string;
  params: Record<string, unknown>;
  notes: string[];
  /** Example parameters with compareTo, for the queries that support it. */
  compare?: Record<string, unknown>;
};
const guide = (
  summary: string,
  params: Record<string, unknown> = {},
  ...notes: string[]
): QueryGuide => ({ summary, params, notes });
const COMPARED_LIST =
  "With compareTo, a row that only one range has is listed with its count of 0 in the other. The largest gains in views come first; sort in direction asc for the largest losses.";
export const queryGuides = {
  "traffic.summary": {
    ...guide(
      "Summarize aggregate traffic in the selected range. With compareTo, compare two ranges or cohorts.",
      {},
      "Views are page views; visitors and sessions are distinct within the selected scope. Duration totals use milliseconds. Read result metadata for the effective range and precision; do not sum distinct counts over buckets.",
      "With compareTo, choose metrics; omit its filter to reuse the current one, null for none. Report both ranges, time zones and filters.",
    ),
    compare: { metrics: ["views", "visitors"] },
  },
  "traffic.timeseries": {
    ...guide(
      "Inspect traffic trends over time. With compareTo, compare aligned buckets of two ranges.",
      { interval: "day" },
      "Choose an interval appropriate for the range. Distinct visitor/session counts per bucket are not additive.",
    ),
    compare: { interval: "day", metrics: ["views", "visitors"] },
  },
  "traffic.sites": guide(
    "Compare member sites of an authorized team.",
    { limit: 20 },
    "Trends are omitted unless interval is explicitly provided. Team totals sum site-level distinct counts rather than deduplicating across sites.",
  ),
  "performance.breakdown": guide(
    "Break down web performance by country or page.",
    { dimension: "geo.country", metric: "lcp" },
    "CLS is dimensionless; LCP, INP, TTFB and FCP are timings. Report only supported statistics and units.",
  ),
  "traffic.pages": {
    ...guide(
      "List page-level traffic and engagement. With compareTo, find the pages behind a change.",
      { limit: 20 },
      "Reuse the same filters and time range for continuation. Do not sum unique visitors across pages.",
      COMPARED_LIST,
    ),
    compare: { sort: { by: "change.views.absolute", direction: "asc" } },
  },
  "traffic.referrers": {
    ...guide(
      "Find external referrer contributions and search sources. With compareTo, find the referrers behind a change.",
      { sort: "views", direction: "desc", limit: 20 },
      "Discover traffic channels separately when channel attribution is needed.",
      COMPARED_LIST,
    ),
    compare: { sort: { by: "change.visitors.absolute" } },
  },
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
  "events.timeseries": guide(
    "Inspect event occurrence trends.",
    { interval: "day" },
    "Event occurrences are not equivalent to page views, visitors or conversions.",
  ),
  "events.detail": guide(
    "Analyze one observed event name.",
    { eventName: "<event name>", interval: "day" },
    "Use events.types to pick an ordinary event name. For a system: eventKey, use query(type=explore) with params.source=event and params.eventTargets containing that key.",
  ),
  "events.types": guide(
    "Discover event names observed in the selected time range.",
    { limit: 20 },
    "Absence in one window does not establish that an event is never emitted.",
  ),
  "events.fields": guide(
    "Inspect available event attribute paths and types.",
    { eventName: "<event name>", limit: 20 },
    "Named lookup is for ordinary events. For a system identity, use Explore eventTargets with the system: eventKey and its authorized payload fields.",
  ),
  "events.field_values": guide(
    "Inspect permitted aggregated values of a typed event attribute.",
    {
      eventName: "<event name>",
      fieldPath: "<field path>",
      fieldValueType: "string",
      limit: 20,
    },
    "Use events.fields for an ordinary event's path and type. For a system event, use Explore with its system: eventKey and the appropriate field permissions.",
  ),
  realtime: guide(
    "Inspect current site activity.",
    {},
    "Realtime is not a historical totals query. Report the actual window from the response.",
  ),
  "realtime.events": guide(
    "Read recent live events.",
    { limit: 20 },
    "Requires analytics_detail:read. Use the returned observation window. Events exclude payloads, URLs and personal identifiers.",
  ),
  "realtime.visitors": guide(
    "Read a sample of visitors observed in recent live visits.",
    { limit: 20 },
    "Requires journey:read and analytics_detail:read. One row per observed pseudonymous visitor. Use realtime with no view for the active visitor estimate.",
  ),
  "realtime.sessions": guide(
    "Read sessions observed in recent live activity.",
    { limit: 20 },
    "Requires journey:read and analytics_detail:read. Session IDs are pseudonymous. Use the returned observation window.",
  ),
  "traffic.patterns": guide(
    "Read page views and sessions by local hour.",
    { basis: "report" },
    "The report basis uses timeRange.timeZone. The visitor basis uses each visitor's observed zone and reports unplaced counts separately. Select up to 31 days.",
  ),
  "goal.summary": {
    ...guide(
      "Summarize the conversion rate of a goal or of an unsaved condition.",
      { goalId: "<goal id>" },
      "Discover goal definitions and their filters first; report the actual conversion basis.",
      'Instead of goalId, expression takes a condition such as event.name eq "signup". Do not create a goal only to analyze it.',
    ),
    compare: { expression: 'event.name eq "signup"' },
  },
  "goal.timeseries": guide(
    "Inspect the conversion trend of a goal or of an unsaved condition.",
    { goalId: "<goal id>", interval: "day" },
    "Keep the goal definition and conversion basis consistent when comparing buckets.",
  ),
  session_paths: {
    ...guide(
      "List the pages and events of sessions in order: where visitors go after a page, before an event, or instead of an end.",
      { start: "page:/pricing", steps: 5 },
      "A path can take any way between its start and end. For fixed steps in order, or steps in several sessions, use a funnel.",
      "Take pages from traffic.pages and event keys from events.types. For the sessions behind a number, use search_records with sessionPath.",
    ),
    compare: { start: "page:/pricing" },
  },
  funnel: guide(
    "Analyze ordered conversion steps for an existing funnel.",
    { funnelId: "<funnel id>" },
    "Read the funnel definition for steps, matching rules and conversion window before interpreting drop-off.",
  ),
  "revenue.summary": {
    ...guide(
      "Summarize revenue, refunds, orders, average order value and buyers for each currency.",
      {},
      "Each currency is on its own unless convertTo converts all orders to one.",
      'For single orders use search_records(type=order). Filter by the order type with event.payload("/kind").',
    ),
    compare: { convertTo: "USD" },
  },
  "revenue.timeseries": {
    ...guide(
      "Inspect revenue, refunds and orders over time for each currency.",
      { interval: "day" },
      "Buckets are listed even without orders. Refunds count when they happened.",
    ),
    compare: { interval: "day", convertTo: "USD" },
  },
  "revenue.breakdown": {
    ...guide(
      "Break revenue down by channel, referrer, campaign, country, device or order type.",
      { dimension: "channel", limit: 20 },
      "This is the session that ordered. attribution.report also credits the sessions before it.",
    ),
    compare: { dimension: "channel", convertTo: "USD" },
  },
  "attribution.report": {
    ...guide(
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
    compare: { conversion: { kind: "purchase" }, dimension: "channel" },
  },
  "attribution.paths": guide(
    "List the sessions that led to conversions, in order, with their number and the time they took.",
    { conversion: { kind: "purchase" }, dimension: "channel" },
    "Use the conversion, counting and lookback of the attribution query to compare both. Paths do not depend on a model.",
  ),
  "traffic.channels": {
    ...guide(
      "Inspect traffic channel distribution. With compareTo, find the channels behind a change.",
      { limit: 20 },
      "Channel classification is not a causal attribution model.",
      COMPARED_LIST,
    ),
    compare: { metrics: ["sessions", "visitors"] },
  },
  retention: guide(
    "Inspect return behavior across cohorts.",
    { granularity: "week" },
    "Distinguish incomplete recent cohorts from observed zero retention; use returned cohort boundaries.",
  ),
  "performance.summary": guide(
    "Summarize site web performance (Web Vitals: TTFB, FCP, LCP, CLS, INP).",
    {},
    "Compare the same metric, unit and statistic.",
  ),
  "performance.timeseries": guide(
    "Inspect the trend of site web performance (Web Vitals: TTFB, FCP, LCP, CLS, INP).",
    { interval: "day" },
    "Compare the same metric, unit and statistic, and read the sample counts of a bucket.",
  ),
  "events.summary": guide(
    "Summarize event activity for the site.",
    {},
    "Use events.types and events.detail for event-specific investigations.",
  ),
  "traffic.breakdown": {
    ...guide(
      "Group traffic by a supported dimension. With compareTo, find the groups behind a change.",
      { dimension: "geo.country", limit: 20 },
      "Discover supported dimensions; unique counts are not additive across groups.",
      "compareTo needs a site and supports views, sessions and visitors; for ratios or other metrics compare traffic.summary with a segment filter, or use Explore. Follow pagination.",
    ),
    compare: { dimension: "geo.country", metrics: ["views"] },
  },
  "traffic.cross_breakdown": guide(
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

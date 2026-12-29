import type { QueryType, Tool } from "@/lib/mcp/analytics";

export interface McpSkillAdapter {
  intent?: string;
  tools: readonly Tool[];
  steps: readonly string[];
  queries?: readonly QueryType[];
  limitations?: readonly string[];
}
export const mcpSkillAdapters: Readonly<Record<string, McpSkillAdapter>> = {
  connect_and_authorize: {
    tools: ["get_context", "discover"],
    steps: [
      "Call get_context; inspect current connection permissions and accessMode. No additional API key is needed.",
      "Discover the requested team or site; verify effective access before acting.",
    ],
  },
  site_inventory: {
    tools: ["discover", "get_resource"],
    steps: [
      "Discover sites with search and optional teamId. Follow cursor if needed.",
      "Use the returned site ID; get_resource(type=site, includeConfig=true) when site metadata is required and permitted.",
    ],
  },
  site_traffic_overview: {
    tools: ["query"],
    steps: [
      "Discover site; query traffic.summary and traffic.timeseries with the same range and filter.",
    ],
    queries: ["traffic.summary", "traffic.timeseries"],
  },
  team_traffic_overview: {
    tools: ["query"],
    steps: [
      "Discover team; query traffic.summary, traffic.timeseries and traffic.sites. Team distinct counts are sums of per-site distinct counts.",
    ],
    queries: ["traffic.summary", "traffic.timeseries", "traffic.sites"],
  },
  site_traffic_comparison: {
    tools: ["query"],
    steps: [
      "Compare current and reference ranges with compareTo; use it with traffic.breakdown, pages, referrers and channels to investigate changes.",
    ],
    queries: [
      "traffic.summary",
      "traffic.timeseries",
      "traffic.breakdown",
      "traffic.pages",
      "traffic.referrers",
      "traffic.channels",
    ],
  },
  team_traffic_comparison: {
    tools: ["query"],
    steps: [
      "Compare aggregate team ranges with compareTo; use traffic.sites or compare single sites for site contributions. A team breakdown does not support compareTo.",
    ],
    queries: ["traffic.summary", "traffic.sites"],
  },
  site_traffic_segmentation: {
    tools: ["discover", "query"],
    steps: [
      "Discover dimensions; run traffic.breakdown or traffic.cross_breakdown for standard metrics. For custom Visit dimensions and measures read query/explore, use source=visit and validate the intended query before executing. Do not add distinct counts or average group ratios.",
    ],
    queries: ["traffic.breakdown", "traffic.cross_breakdown", "explore"],
  },
  team_traffic_segmentation: {
    tools: ["discover", "query"],
    steps: ["Discover supported team dimensions; run traffic.breakdown."],
    queries: ["traffic.breakdown"],
  },
  scoped_visit_scalars: {
    tools: ["discover", "get_help", "query_scoped_explore"],
    steps: [
      "Discover accessible sites or teams, then request capability discovery with scopedExplore.subject.",
      "Use query_scoped_explore to validate or explain one discovered capability, including exact counts, site ranking, hourly views, or observed Session or Visitor distributions. Supply a discovered teamId for OAuth team selection.",
      "For either observed histogram only, optionally supply query.pageObservations with one literal page.path equality; only matching Pages contribute, without selecting entire Sessions or Visitors.",
      "Execute when an actual count is needed. Report the chosen subject and effective half-open window. Do not present null or a denied grant as zero.",
    ],
    limitations: [
      "Exact raw counts without generic filters, site rankings for 1 to 50 authorized sites, or at most 100 complete reporting-hour buckets with an explicit IANA time zone. Site-local distinct counts and the observed Session depth histogram are not additive across time. Histograms contain no identities and do not describe lifetime behavior. A Visitor’s zero observed Session keys are not proof of no sessions. Named Event counts and their site rankings need one namespaced key. No comparisons, arbitrary grouping, historical all-event rollups, or batching.",
    ],
  },
  page_referrer_and_filter_exploration: {
    tools: ["discover", "query", "process_filter"],
    steps: [
      "Use traffic.pages, traffic.channels and traffic.referrers; use filter_values to find candidates and process_filter to validate a filter.",
    ],
    queries: [
      "traffic.pages",
      "traffic.channels",
      "traffic.referrers",
      "filter_values",
    ],
  },
  performance_analysis: {
    tools: ["query"],
    steps: [
      "Run performance.summary or performance.timeseries; performance.breakdown supports geo.country and page.path.",
    ],
    queries: [
      "performance.summary",
      "performance.timeseries",
      "performance.breakdown",
    ],
  },
  event_analysis: {
    tools: ["query", "search_records", "get_record"],
    steps: [
      "Start with events.summary, events.timeseries and events.types. Preserve eventKey rather than merging equal display names. Use events.detail for an ordinary observed name; for system identity or custom aggregate dimensions/measures use Explore with observed eventTargets.",
      "Read query/explore and filter/event_identity. Select source and grain deliberately; validate via query(mode=validate) when filtering on event.key/source. Discover event fields before using payload, and use search_records/get_record only for permitted detail questions.",
    ],
    queries: [
      "events.summary",
      "events.timeseries",
      "events.types",
      "events.detail",
      "explore",
    ],
  },
  revenue_analysis: {
    tools: ["query", "search_records"],
    steps: [
      "Query revenue.summary; use convertTo when one total over several currencies is wanted, and compareTo for a change between two ranges.",
      "Explain it with revenue.timeseries and revenue.breakdown; use attribution.report to credit the sessions before the order as well.",
      "List single orders with search_records(type=order) only when they are asked for. Report amounts with the exponent of their currency, never add currencies, and mention non-zero diagnostics and orders without a link.",
    ],
    queries: [
      "revenue.summary",
      "revenue.timeseries",
      "revenue.breakdown",
      "attribution.report",
    ],
  },
  attribution_analysis: {
    tools: ["query"],
    steps: [
      "Query attribution.report for the conversion in question: a purchase, event, page, goal or an unsaved condition. Start with last_non_direct and channel; add models to see how the credit depends on them, and creditedTo to look into one source by another dimension.",
      "Query attribution.paths with the same conversion, counting and lookbackDays for the order, number and delay of sessions. Report the model and lookback, and how many conversions could not be attributed. Credit does not prove a cause.",
    ],
    queries: ["attribution.report", "attribution.paths"],
  },
  path_analysis: {
    tools: ["query", "search_records"],
    steps: [
      "Query session_paths. Set start to see where visitors go next, direction=backward with end to see what comes before, and both for the ways between them; missed shows the sessions that do not arrive.",
      "If most paths differ, merge pages with directories or leave out steps with exclude. Use a funnel for fixed steps in order. Report the share of sessions with its denominator, and the paths within other.",
      "To look at the sessions behind a number, use search_records with type=session and the same options in sessionPath, with at or path for one place or path. Requires analytics_detail:read and journey:read.",
    ],
    queries: ["session_paths", "traffic.pages", "events.types"],
  },
  event_schema_exploration: {
    tools: ["query"],
    steps: [
      "Query events.types, then events.fields, then events.field_values using the actual path and type. Additional schema/detail permission is required.",
    ],
    queries: ["events.types", "events.fields", "events.field_values"],
  },
  funnel_analysis_and_management: {
    tools: [
      "discover",
      "get_resource",
      "save_resource",
      "delete_resource",
      "query",
    ],
    steps: [
      "Discover funnel resources; read the definition. Analyze with query funnel. Only when requested, preview a mutation and execute with idempotencyKey or expectedVersion; read back. Preview deletion and confirm exact ID/version.",
    ],
    queries: ["funnel"],
  },
  goal_analysis_and_management: {
    tools: [
      "discover",
      "get_resource",
      "save_resource",
      "delete_resource",
      "query",
      "process_filter",
    ],
    steps: [
      "Discover goals and validate the conversion definition. Query goal.summary or goal.timeseries; for a question about a condition nobody saved, use expression instead of creating a goal. For requested changes, preview, execute and read back; delete only with exact ID/version confirmation.",
    ],
    queries: ["goal.summary", "goal.timeseries"],
  },
  custom_analysis_management: {
    tools: [
      "discover",
      "get_help",
      "get_resource",
      "save_resource",
      "delete_resource",
    ],
    steps: [
      "Resolve the site and discover custom_analysis and analysis_preset resources. Fetch the custom_analysis save schema for exact inputs.",
      "Use save_resource with dryRun to prepare an editable Canvas or preview the selected cards. Inspect any catalog limits and per-card result states.",
      "To execute a requested create or copy, reuse a stable idempotencyKey. Use the current expectedVersion for edits and confirm the ID and version when archiving.",
    ],
  },
  site_annotation_management: {
    tools: ["discover", "get_resource", "save_resource", "delete_resource"],
    steps: [
      "Discover annotations; read the current definition. Preview requested writes, confirm deletion explicitly, and verify by reading back.",
    ],
  },
  retention_analysis: {
    tools: ["query"],
    steps: [
      "Query retention with appropriate granularity; distinguish incomplete cohorts from observed zero.",
    ],
    queries: ["retention"],
  },
  visitor_and_session_investigation: {
    tools: ["search_records", "get_record"],
    steps: [
      "Use a range no longer than seven days. Search permitted visitor/session summaries, then list the pages and events of one with type=event and relatedTo, newest first, using the same range. Do not identify pseudonymous individuals.",
    ],
  },
  realtime_monitoring: {
    intent:
      "Read the current active visitor estimate or authorized live events and sessions.",
    tools: ["query"],
    steps: [
      "Use realtime with no view for the active visitor estimate. Use realtime.events with analytics_detail:read, or realtime.sessions and realtime.visitors with journey:read and analytics_detail:read, for limited samples.",
      "Report the capture time and window. Historical records and realtime observations are different datasets.",
    ],
    queries: [
      "realtime",
      "realtime.events",
      "realtime.sessions",
      "realtime.visitors",
    ],
  },
  saved_filter_inspection: {
    intent: "Find, inspect and manage reusable saved filters.",
    tools: [
      "discover",
      "get_resource",
      "process_filter",
      "save_resource",
      "delete_resource",
    ],
    steps: [
      "Discover saved_filter resources. Read the selected definition and preserve its scope when applying it.",
      "Validate the DSL with process_filter. Preview requested creates or updates with save_resource. For execution, supply an idempotency key on create or the current version on update.",
      "Preview deletion and confirm the exact ID and version. Saved filters can be used by downstream consumers.",
    ],
  },
  project_inventory_and_management: {
    intent: "List, inspect, create, or update Web projects.",
    tools: ["discover", "get_resource", "create_site", "update_site"],
    steps: [
      "Discover teams, then discover(type=project,teamId) and follow pagination.nextCursor. Read get_resource(type=project,subject={type:site,id},id) for type, stable slug and domain.",
      "For Web creation use create_site with a whole-team grant, valid domain and type=web or omitted. For changes read site metadata with includeConfig=true and use its version, preview and execute update_site. Verify project identity afterwards.",
    ],
    limitations: [
      "MCP cannot delete projects. The public API has a separately authorized delete operation. Type is immutable; null legacy domain requires repair.",
    ],
  },
  site_management: {
    intent: "Read, create or update a site after reviewing its current state.",
    tools: ["discover", "get_resource", "create_site", "update_site"],
    steps: [
      "Discover an authorized whole team for creation; preview and execute with an idempotency key. For update, read metadata/version and preview the patch. MCP does not support deleting sites.",
    ],
    limitations: [
      "MCP supports site read/create/update, but not deletion. Use a separately authorized API operation if required.",
    ],
  },
  site_settings_management: {
    tools: ["get_resource", "update_site", "update_site_settings"],
    steps: [
      "Read current tracking_settings and site metadata. Preview requested changes; use latest versions, then verify with a read. Sharing is changed via update_site.",
    ],
  },
  batch_reporting: {
    tools: ["query_batch"],
    steps: [
      "Read query_batch full help for the actual budget and discover capability execution weights. Select independent queries with unique IDs whose combined weight fits the budget. Explore is not batch eligible.",
      "Select only needed resultFields when responses are large; do not assume projection reduces provider cost. Inspect each result and retry only failed reads.",
    ],
  },
  tracker_installation_and_ingestion: {
    tools: ["get_tracking_setup", "verify_tracking"],
    steps: [
      "Retrieve supported installation instructions. After user installs the script, verify configuration and recent collection evidence. Do not send synthetic traffic.",
    ],
  },
};

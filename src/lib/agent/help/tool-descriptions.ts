import type { Tool } from "@/lib/mcp/analytics";

export const toolDescriptions = {
  get_context:
    "Inspect the connection identity, granted permissions and access mode.",
  discover:
    "Find accessible sites, teams, resources and analysis capabilities before choosing an operation.",
  get_help:
    "Discover documentation, exact contracts, domain rules, usage examples and task-oriented skills.",
  query:
    "Query aggregate site or team analytics: traffic, events, performance, revenue, goals, funnels, attribution, session paths, retention and more, also compared between two ranges. params lists the parameters of each view; get_help has the details.",
  query_scoped_explore:
    "Read exact raw counts, site rankings, hourly views, or observed Session and Visitor histograms. Use get_help for the contract.",
  query_batch:
    "Run independent analytics queries together for reports and comparisons.",
  process_filter:
    "Build, validate and transform reusable or complex analytics filter expressions.",
  get_resource:
    "Read analysis definitions, site configuration, dashboard cards or supported analysis results.",
  save_resource:
    "Create or update reusable analysis resources and dashboards. Supports a non-writing preview; see get_help for resource-specific guidance.",
  delete_resource:
    "Preview and confirm deletion or archival of an analysis resource. Requires explicit resource and version confirmation.",
  create_site:
    "Create a site in an authorized team and prepare tracking setup. Supports a non-writing preview.",
  update_site:
    "Edit site metadata and public sharing configuration with version checking.",
  update_site_settings:
    "Edit tracking, privacy and blocking settings with a best-effort version check.",
  get_tracking_setup:
    "Retrieve supported SDK installation information for an authorized site.",
  verify_tracking:
    "Inspect tracking configuration and recent evidence of collection without sending test traffic.",
  search_records:
    "Find permitted event, order, visitor or session records and related activity.",
  get_record: "Inspect one permitted event, visitor or session summary.",
  query_system:
    "Inspect instance-level scheduled task performance and recent runs.",
  get_system_detail: "Inspect an individual system task run for diagnosis.",
} satisfies Record<Tool, string>;

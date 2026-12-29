import type { Tool } from "@/lib/mcp/analytics";

const helpSite = { type: "site", id: "<site id>" };
const helpRange = { kind: "preset", preset: "last_7_days", timeZone: "UTC" };
const queryHelpExample = {
  type: "traffic",
  view: "summary",
  subject: helpSite,
  timeRange: helpRange,
};
export const toolGuides: Record<Tool, { example: object; notes: string[] }> = {
  get_context: {
    example: {},
    notes: [
      "OAuth connection permissions are editable without reconnecting. Deliberately downscoped credentials may remain restricted. Discover effective permissions for the target team or site.",
    ],
  },
  discover: {
    example: { type: "site", teamId: "<team id>", limit: 20 },
    notes: [
      "Use the returned cursor for additional pages. Empty teams are valid.",
      "Use type resource and resourceType to find analysis definitions. For insights use a site or team subject. Team results include authorized site analysis coverage and an opaque cursor.",
      "Use dashboard_definition and visualization to discover the fixed definitions and chart presets of dashboard cards. These are static product definitions, not proof that a source is accessible.",
      "Use system_event with an authorized site subject to get registered system event identities and typed targets for Explore. By default no settings or observed data are read. With site OAuth tracking:read, includeConfiguration reports browser producer selection only. Use query(type=events,view=types) for observations.",
      "Use capability with a site/team subject to inspect effective query types. Connection-level capability is only a ceiling.",
      "For bounded raw Visit or named Event counts and scoped views rankings or series, use capability with scopedExplore.subject. Do not combine it with legacy discovery selectors.",
      "For static catalogs use items, cursor and hasMore with search and limit. Each item describes a capability; continue pagination when needed.",
    ],
  },
  query: {
    example: queryHelpExample,
    notes: [
      "Use get_help(topic=query,detail=schema) for the shared envelope and paged query directory; follow get_help(topic=query,item=<type>.<view>,detail=schema) for the exact params, or item=<type> for its views.",
      "To compare two ranges or cohorts, add compareTo instead of subtracting two results. Its help names the types that support it.",
      "Absolute end is exclusive; presets use calendar days in the specified IANA time zone.",
      "Reuse the same time range, subject and filters when continuing a cursor. A frozen time window is not a database snapshot.",
      "UV and sessions are distinct counts and are not additive across breakdown cells.",
      "validate checks parameters, subject, time and filter plan without executing analytics; explain adds the logical source requirement and reference range. Neither proves data availability or resource existence. execute returns analytics results.",
      "Use mode=execute to answer a numerical question. Do not report validated parameters as observed metrics.",
    ],
  },
  query_scoped_explore: {
    example: {
      request: {
        mode: "validate",
        subject: {
          type: "sites",
          siteIds: ["<first site ID>", "<second site ID>"],
        },
        query: { capability: "visit.views", timeRange: helpRange },
      },
    },
    notes: [
      "Use discover with type=capability and scopedExplore.subject before choosing this operation.",
      "Use 2–50 distinct sites from the same tenant for an explicit set. One inaccessible site rejects the whole request; team reads include only accessible sites.",
      "For an OAuth team subject, pass a top-level teamId from team discovery. For an API key, omit teamId to use the authenticated tenant.",
      "For event.count and event.count_by_site, pass one exact namespaced eventKey such as custom:checkout or system:@purchase. Validation does not prove the event has occurred.",
      "For a complete ranking, use visit.views_by_site or event.count_by_site on 1 to 50 authorized sites. Rows return site IDs and counts only; there are no zero-filled sites.",
      "For visit.views_by_hour or event.count_by_hour, choose a half-open absolute range aligned to complete local-hour boundaries, 100 buckets maximum. Use UTC bucket boundaries, not a repeated local label, as keys.",
      "For session.observed_views_histogram, use one report window and read only observed views per site-local Session. Do not infer lifetime depth; empty returns null buckets, unlike zeros in measured bands.",
      "For visitor.observed_sessions_histogram, 0 is an observed Visitor with no nonblank Session key in the report; a report without observed Visitors instead returns null buckets.",
      "For visitor.page_event_conversion, send one exact eventKey. eventCount counts occurrences, not visitors. The rate divides observed Page visitors who also had the event by all observed Page visitors in the same site-local window. Counts are exact. ratePrecision is exact for binary-exact quotients, binary64 for a rounded finite quotient (e.g. 2/3), and not-applicable when D=0. Null means no denominator; neither ordering nor attribution is implied.",
      "Only the two histograms accept query.pageObservations with field=page.path, operator=eq and an exact value such as /pricing. Counts use matching Pages before grouping; no whole-entity eligibility, other filters, or comparison. A zero Visitor band means no Session key on matching Pages, even if that Visitor had a Session elsewhere.",
      "For distinct counts use one full window; do not sum across time buckets or interpret site-local visitors as cross-site unique people.",
      "Validate and explain read no analytics facts. Execute still checks actual fact volume. The range end is exclusive.",
    ],
  },
  query_batch: {
    example: { queries: [{ id: "summary", ...queryHelpExample }] },
    notes: [
      "At most 8 queries; unique IDs are required. Results are independent and partial failures contain an error code.",
      "A batch shares a clock, not a database snapshot. Reduce page sizes or split queries when a response is too large.",
    ],
  },
  process_filter: {
    example: {
      subject: helpSite,
      action: "validate",
      filter: { type: "dsl", expression: 'geo.country eq "US"' },
    },
    notes: [
      "For combine supply other and operator (and/or). Preserve the returned scope when converting.",
      "Saved filters require analysis:read and resource visibility to the current identity. Discover filter_field for the currently supported fields.",
    ],
  },
  get_help: {
    example: { topic: "query", item: "traffic.sites", detail: "schema" },
    notes: [
      "Use brief for an overview, full for a workflow example, and schema for exact input definitions.",
    ],
  },
  get_resource: {
    example: {
      subject: helpSite,
      type: "goal",
      id: "<goal id>",
      view: "definition",
    },
    notes: [
      "Discover resource IDs first. Use data or both with timeRange to request analysis results.",
      "For a dashboard use view=data or both with cardId, or view=data with up to four cardIds. timeRange is optional. At most eight unique queries per card; identical queries are reused. See dashboard/data and dashboard/definitions for supported binding shapes and exact result semantics; unsupported, error and partial states must not be presented as successful rendering.",
      "For site management metadata pass includeConfig=true with view=definition (site:read). For tracking and privacy settings use type=tracking_settings, id=subject.id, view=definition (tracking:read). The result contains tracking, privacy and canonical blocking-rule fields plus a shared version.",
    ],
  },
  save_resource: {
    example: {
      subject: helpSite,
      type: "goal",
      action: "create",
      dryRun: true,
      data: { name: "US visitors", filterDsl: 'geo.country eq "US"' },
    },
    notes: [
      "Dry run validates without writing. Execute create with a unique idempotencyKey. Update requires id and expectedVersion from get_resource.",
      "Dashboard preview returns actual 2/4/6-column placements, utilization and changed card IDs; dataExecution=not_run means card queries have not been executed; data.previewCard reads one card of the draft; data.previewCards reads up to four. A preview does not reserve a version.",
      "Read back the returned resource ID and version after mutation. For dashboard updates, use cardEdits and defaults when preserving unrelated cards; never combine them with config.",
    ],
  },
  delete_resource: {
    example: { subject: helpSite, type: "goal", id: "<goal id>" },
    notes: [
      "First request returns a preview. Repeat with confirmId and expectedVersion to delete or archive.",
    ],
  },
  create_site: {
    example: {
      teamId: "<team id>",
      idempotencyKey: "<unique key>",
      dryRun: true,
      data: { name: "Documentation", domain: "docs.example.org" },
    },
    notes: [
      "Requires a whole-team grant and owner/admin role. Execution requires idempotencyKey; retry with the same key and payload after an interrupted response.",
      "A site-only grant cannot create a site, even when it covers every currently existing site.",
    ],
  },
  update_site: {
    example: {
      subject: helpSite,
      id: helpSite.id,
      expectedVersion: "<version from get_resource>",
      dryRun: true,
      data: { name: "Documentation" },
    },
    notes: [
      "Read the site with includeConfig=true first. A stale version returns conflict; fetch the latest version and review before retrying.",
      "The preview contains before/after fields. Only metadata and public sharing can be edited here; tracking settings use update_site_settings. A domain change may require updating the website integration.",
    ],
  },
  update_site_settings: {
    example: {
      subject: helpSite,
      id: helpSite.id,
      type: "tracking",
      expectedVersion: "<version from get_resource>",
      dryRun: true,
      data: { trackHash: false },
    },
    notes: [
      "Read type=tracking_settings first. Tracking, privacy and blocking writes share one content version. The check bypasses Edge Cache but KV is eventually consistent; concurrent writes can still race.",
      "When updating allowedDomains, pass the complete list returned in tracking.allowedDomains, including the primary site domain as the first entry.",
      "For versioned domain/path rules use type=blocking instead of legacy allowedDomains/excludedPaths. Patch only the desired fields; each supplied field replaces its complete rule list. Read blocking.fields for canonical lines and sources. A leading '-' is an allow exception.",
      "Dry runs use the same normalization as persisted writes and return changed public settings, including coupled privacy/tracking fields. They do not reserve a version.",
      "Read back tracking_settings after writing. KV content version checks are best effort, not atomic; do not blindly retry a conflict.",
    ],
  },
  get_tracking_setup: {
    example: { subject: helpSite },
    notes: [
      "Returns only installation methods supported by the running server. Use the returned data.src and snippet; do not invent a different origin or site ID.",
      "Installation must occur on the actual target website. Retrieving a script does not install it or send analytics data.",
    ],
  },
  verify_tracking: {
    example: { subject: helpSite },
    notes: [
      "Recent aggregate evidence is best-effort and included only with analysis:read. It does not prove the SDK is installed; no synthetic traffic is sent.",
      "Distinguish configuration present/missing, recentAnalyticsStatus available/unavailable/not_authorized, and clientInstallation=unverified. Zero observed traffic is not proof of a broken installation.",
    ],
  },
  search_records: {
    example: {
      subject: helpSite,
      type: "event",
      timeRange: helpRange,
      page: { limit: 20 },
    },
    notes: [
      "To follow a visitor or session, use type=event with relatedTo: it lists the pages and events with their paths, newest first.",
      "Maximum seven days, or 366 for orders and with sessionPath. Visitor/session and related events require journey:read. Pass pagination.nextCursor unchanged for the next page.",
      "To read a session of a longer list with get_record or relatedTo, use a range of up to seven days around its startedAt and endedAt.",
    ],
  },
  get_record: {
    example: {
      subject: helpSite,
      type: "session",
      id: "<session id>",
      timeRange: helpRange,
    },
    notes: [
      "Use the same resolved range as the list. Identity, query strings, full referrer addresses and payload are excluded.",
    ],
  },
  query_system: {
    example: { type: "task_runs", limit: 20 },
    notes: [
      "Use tasks for aggregated performance or task_runs to list individual run IDs. Instance administrator and system:read required.",
    ],
  },
  get_system_detail: {
    example: { type: "task_run", id: "<run id>" },
    notes: [
      "Get a run ID from query_system(type=task_runs). Logs and error messages are excluded.",
      "Report observed task state and duration; a partial or failed state alone does not establish root cause.",
    ],
  },
};

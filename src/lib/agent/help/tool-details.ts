import type { Tool } from "@/lib/mcp/analytics";

type ToolDetail = {
  useCases: string[];
  parameters: Record<string, string>;
  result: string;
  limitations: string[];
};
export const toolDetails = {
  get_context: {
    useCases: [
      "Inspect the current connection before choosing operations or diagnosing permission errors.",
    ],
    parameters: {},
    result:
      "authentication, current scopes and access mode (or API-key team/site restriction). The reauthorization guidance field describes how to edit connection permissions; ordinary edits do not require reauthorization. Its everyCall scopes apply to every call, and furtherScopes lists what an operation needs besides them.",
    limitations: [
      "Connection scope is not target permission. Use discover for a specific site or team.",
    ],
  },
  discover: {
    useCases: [
      "Find IDs and effective permissions; select a valid metric, dimension or dashboard definition.",
    ],
    parameters: {
      includeConfiguration:
        "system_event only: opt into effective site OAuth analytics:read + tracking:read to return browserCollection.configured. on/off describes selection of a browser producer, not effective collection, a server writer, or observed data; unavailable settings are unknown, and server-only events are not_applicable.",
      type: "Select site/project/team/resource for concrete objects, or metric/dimension/filter_field/capability/dashboard_definition/visualization for capability catalogs. system_event lists registered event identities.",
      subject:
        "Select a site or team for target-resolved discovery; system_event requires an accessible site and analytics:read, and dashboard resources require personal or team ownership.",
      teamId:
        "Only with type=site or project; required for OAuth project discovery.",
      resourceType:
        "Required for type=resource. Insights use site/team; notification rules use team; Dashboard uses personal/team. Goals, funnels, saved filters and annotations use a site.",
      insightFilters:
        "For insight discovery, filter by category, status, importantOnly or half-open local calendar dates from/to. With a team subject, siteIds selects up to 50 authorized sites.",
      queryType:
        "For metric, dimension or capability, restrict to a supported query. An explicit explore capability includes target-resolved detailed limits.",
      scopedExplore:
        "Only with type=capability. Supplies the subject and optional teamId for query_scoped_explore capability discovery, instead of legacy subject/queryType selectors.",
      source:
        "For Explore metric/dimension only: visit or event. Discover returns predefined Visit metrics and numeric field identifiers, or Event aggregate operations, count entities and permitted payload types. Dimension uses specify supported grains.",
      search: "Search returned catalog entries or names.",
      cursor:
        "Continuation from the same discovery type, queryType, source, search, subject and insight filters.",
      limit: "Bound the page; use items or sites/teams as documented.",
    },
    result:
      "Project discovery returns items and pagination.nextCursor; search name/domain/private slug. Site/team discovery returns sites/teams with cursor. For an OAuth connection, everySite holds the teamId and effective scopes shared by all sites on that page; one that differs between them is on each site instead. Concrete resources include identifiers and a continuation. Static catalogs return paged items, hasMore and cursor. Capability items include their query subject and requiredScopes; effectiveScopes describes target-resolved access when a subject is supplied.",
    limitations: [
      "Static definitions and visible tools are not proof that every operation or binding is authorized. Registered event identifiers are not evidence of site enablement, occurrences, or write permission.",
      "Metric/dimension entries distinguish selectable input identifiers from result-only fields in uses. Use queryType to avoid mixing namespaces. Consult each use meaning, field path and grain; generic metric IDs may have different semantics in different queries. Additive only over disjoint observations; never sum unique counts across overlapping groups.",
    ],
  },
  get_help: {
    useCases: [
      "Find tool instructions, exact contracts, domain semantics and workflows.",
    ],
    parameters: {
      topic: "Omit for the compact directory, or select a tool/topic ID.",
      item: "Select a listed query, resource, skill or domain subtopic.",
      detail:
        "brief is concise; full contains operational guidance; schema contains exact machine contracts where applicable. Query root schema is the shared envelope and query directory; select item for the exact type-specific params schema.",
      search: "Filter directory entries.",
      cursor: "Continue the same directory search.",
      limit: "Bound directory page length.",
    },
    result:
      "A directory, selected guide, or input schema with related references. Follow returned topic/item pairs.",
    limitations: ["Static help never grants additional permissions."],
  },
  query: {
    useCases: [
      "Read numerical traffic, event, conversion, retention or performance evidence.",
    ],
    parameters: {
      subject:
        "Use a discovered site or team ID. Not all query types support teams.",
      type: "What the query is about: traffic, events, performance, revenue, goal, attribution, session_paths, funnel, retention, realtime, explore or filter_values.",
      view: "How to look at it, for a type with views. The default is the first view in get_help(topic=query,item=<type>).",
      mode: "execute returns results; validate/explain do not execute analytics.",
      timeRange:
        "Preset or absolute range; absolute end exclusive; default last_7_days.",
      filter:
        "Optional discriminated filter: {type:dsl,expression:string}, {type:inline,expression:expression AST}, or {type:saved,id}. Saved filters require analysis:read; team queries do not support saved filters.",
      scope: "auto/event/session/visitor; affects which observations match.",
      params:
        "Inputs of the type and view, listed in the tool description; item=<type>.<view> with detail=schema has the exact schema.",
      compareTo:
        "Optional {timeRange, filter?} to answer with current, reference and change. timeRange {kind:previous} is the same length just before the range of the query. Omit its filter to use the same one, null for none. Supported by traffic.summary, timeseries, breakdown, pages, referrers and channels, which then take other params, and by the revenue views, goal.summary, attribution.report and session_paths.",
      resultFields:
        "Optional array of up to 16 unique exact top-level data field names from the executed response; [] omits data fields except pagination. Not JSON paths or wildcards. Omit for the full result. Selection happens after authorization and query execution, not in the provider. Pagination and meta are retained; unknown fields fail on execution.",
    },
    result:
      "data contains operation-specific results. meta includes queryType (type and view), operation, subject, requestedScope, plannedScope, filterApplied, resolvedRange, capturedAtMs (when the data was read), filterRange, filterRangeEmpty, readRange and fullHistory if a filter evaluates or reads another range than the report, provider metadata and referenceRange if applicable. plannedScope is the logical plan, not a guarantee about physical execution. Realtime omits resolvedRange. resultFields is echoed if supplied. Non-execution modes return validated params and logical plan information; selection keys are checked only on execution.",
    limitations: [
      "Do not infer causation from a breakdown or sum distinct counts across buckets.",
    ],
  },
  query_scoped_explore: {
    useCases: [
      "Count views or sum site-local distinct sessions or visitors, without filters or grouping.",
      "Count occurrences of one exact ordinary or registered system event across accessible sites.",
      "Rank views or occurrences of one exact Event across at most 50 authorized sites, using stable site IDs.",
      "Read an exact raw Visit series over complete reporting hours, including both sides of a daylight-saving fold.",
      "Count observed Sessions in visit-depth bands of 1, 2, 3–5 and 6+ views in the report window.",
      "Count site-local observed Visitors by 0, 1, 2 or 3+ distinct nonblank Session keys on those same views.",
      "For either histogram, count only Page observations matching one exact path.",
      "For one eventKey, compare its occurrence count, observed Page visitors, and their overlap with identifiable Event visitors; this is not an ordered funnel.",
    ],
    parameters: {
      request:
        "Shared scoped Explore request with subject, validate/explain/execute mode, and a capability from discovery: visit.views, visit.sessions, visit.site_local_visitors, event.count, event.count_by_site or event.count_by_hour with one exact eventKey, visit.views_by_site for a views ranking, visit.views_by_hour for an hourly series, session.observed_views_histogram for observed Session depth, visitor.observed_sessions_histogram for observed Visitor Session memberships, or visitor.page_event_conversion for the Page/Event visitor intersection using one eventKey.",
      teamId:
        "Required for OAuth team selection. API keys derive the team from the credential.",
    },
    result:
      "Execute returns an exact scalar value, complete site ranking, hourly rows, an observed Session or Visitor histogram, or counts and nullable rate for a Page/Event visitor intersection for the effective half-open range. For scalar metrics, zero means there were no qualifying observations or identities; a verified empty API-key team returns null. Explain counts planned fact statements, excluding authorization metadata reads.",
    limitations: [
      "No generic filters or scope selectors, compare, arbitrary dimensions or intervals, raw Session/Visitor rows, public shares or batch mode.",
      'Only the two histograms accept query.pageObservations: {"field":"page.path","operator":"eq","value":"/pricing"}. Equality trims text but is case-sensitive. Grouping uses matching Pages only; it does not include the other Pages of matching Sessions or Visitors. When used, validate, explain and execute report observationScope=matching-report-pages. All in-window Pages, including nonmatches, still count toward the execution budget. Omit pageObservations for all observed report Pages.',
      "visit.views_by_hour and event.count_by_hour need an absolute range with an explicit IANA time zone and at most 100 complete reporting-hour buckets. Start and end are UTC keys; utcOffsetSeconds distinguishes repeated local hours. Event series use occurrence time, including standalone events; an authorized custom name known to the selected sites may have no observations. Unregistered system keys and custom names unknown to these sites are errors; names belonging only to other sites are indistinguishable from unknown. Missing observations are not zero-filled. possibleBuckets counts calendar buckets, not collected data. A verified empty API-key team returns null rows.",
      "visit.views_by_site and event.count_by_site fix the site dimension and sort by count descending, then stable site ID ascending for ties. Sites without observed views are omitted. No names, pagination, or partial ranking; narrow the subject if the authorized team has more than 50 sites.",
      "For event.count and event.count_by_site, use custom:<name> or system:<registered name> (custom:@purchase and system:@purchase are separate). The count uses the Event's own site and occurrence time, whether linked to a Visit or standalone. No all-event rollups or payloads are available here.",
      "session.observed_views_histogram counts only nonblank site-local Session keys observed in the report. No full-session depth or cross-window addition. Empty has null buckets; in an observed histogram a zero band is measured. No Session identifiers.",
      "visitor.observed_sessions_histogram uses the Session keys observed on each Visitor’s own raw Pages. Zero means no nonblank Session key observed, not a confirmed absence of sessions. No Visitor identifiers, cross-site identity, lifetime claims, or addition of memberships across Visitors/time.",
      "visitor.page_event_conversion uses the Event's own occurrence window and the Page window, with site-local visitor identity. Repeat events can increase eventCount without increasing convertedPageVisitors; countsPrecision is exact, while ratePrecision may be exact, binary64 (e.g. 2/3) or not-applicable; no Page visitor means a null rate, not zero. No event payloads, visitor IDs, ordering, or attribution.",
      "Session and visitor IDs are distinct within each site for the full window. Totals are sums of those site-local counts, not cross-site unique people, and do not add across time buckets.",
      "This capability does not override credential restrictions, turn an empty OAuth site grant into team access, or replace existing general single-site query Explore.",
    ],
  },
  query_batch: {
    useCases: [
      "Combine independent read questions with a consistent captured time.",
    ],
    parameters: {
      queries:
        "1–8 query requests with unique id; each uses the query contract except Explore, which must use query directly.",
    },
    result:
      "asOf (epoch ms), partial and results array in input order with caller id and ok per item. Successful items contain value (the normal query result); failed items contain error. Match by id, inspect ok, and retry only failed reads. Oversized results may be replaced with response_too_large. Inspect recovery/help on failed items when present.",
    limitations: [
      "Shared clock is not a database snapshot. Concurrency, weighted query cost, deadline and response size are bounded; 8 expensive queries may exceed the weight budget. Do not batch dependent operations.",
    ],
  },
  process_filter: {
    useCases: [
      "Build, normalize, combine or explain a filter before using it.",
    ],
    parameters: {
      subject: "Authorized site.",
      action: "validate, normalize, convert, combine or explain.",
      filter:
        "Use the exact filter union: dsl with expression string (recommended), inline with expression AST, or saved with id. The tool list only names the AST; detail=schema returns it in full.",
      other: "Second filter only for combine.",
      operator: "and/or only for combine.",
      scope:
        "Optional auto, event, session, or visitor. Choose an explicit scope if validation returns scope_required.",
    },
    result:
      "validate returns valid, validated, scope, executed=false; explain returns scope, expansion, requiresRawSource, operation=overview, executed=false. normalize, combine and convert return dsl for reuse as {type:dsl,expression:dsl}, the equivalent expression AST, scope and an optional fingerprint. If scope_required is returned, choose from allowedScopes and retry explicitly; no data was queried. Preserve the selected scope when reusing the expression. For other operations use query mode=validate with the real parameters.",
    limitations: [
      "Saved filters require analysis:read and actual resource visibility. For Explore-specific event.key/source fields use query(type=explore,mode=validate) instead of process_filter, which validates traffic queries.",
    ],
  },
  get_resource: {
    useCases: [
      "Read an existing definition or resource-specific analysis; obtain a version for mutation.",
    ],
    parameters: {
      subject: "Site for site-level resources, personal/team for dashboards.",
      type: "Select actual resource type.",
      id: "Discovered resource ID; site and tracking_settings must match site subject.",
      view: "definition; data/both for supported analysis resources. Use data for up to four Dashboard cards.",
      timeRange:
        "Optional data read range. For dashboard cards, omission uses the dashboard default range in UTC; binding-specific ranges override it.",
      includeConfig:
        "Site metadata or complete Dashboard configuration. Omit for tracking_settings, which already includes settings. Omit when reading cards.",
      configVersion:
        "Dashboard only. Canvas V2 is the default and the only accepted selector. A V1 row is converted on read without saving or advancing its revision.",
      includeReferences:
        "OAuth definition reads for goal/funnel/saved_filter only. Bounded visible dashboard reference scan; never a global dependency check.",
      cardId: "Single dashboard card; mutually exclusive with includeConfig.",
      cardIds:
        "For dashboard view=data, one to four unique card IDs instead of cardId.",
    },
    result:
      "Most analysis definition reads return data and version; project definition returns data (type, slug, domain) only. Use site metadata for the edit version. Dashboard summaries provide card IDs, revision and edit/delete indicators. Tracking settings contain tracking/privacy/blocking and one shared version.",
    limitations: [
      "For Dashboard view=data, use cardId or up to four unique cardIds. For view=both, use cardId. Omit includeConfig for either data view.",
      "Dashboard MCP responses use typed-dataset-refs-v1: resolve each query's datasetId/referenceDatasetId in datasets/referenceDatasets. If MCP text is a canvas_card_data_reference receipt, read the result in structuredContent.data; status partial with metadata.rowsOmitted on a table means that rows were left out to fit. If it is a dashboard_reference, a long dashboard was sent once: read structuredContent. See dashboard/data for limits and statuses.",
    ],
  },
  save_resource: {
    useCases: [
      "Create or update goal, funnel, annotation, saved filter or dashboard.",
    ],
    parameters: {
      subject: "Match resource ownership.",
      type: "Select the resource contract via get_help(topic=save_resource,item=type,detail=schema).",
      action: "create or update.",
      data: "Resource-specific fields. For dashboard updates use cardEdits (add_preset, upsert, remove, move, resize, reset_layout) and defaults, or config, not both.",
      id: "Required for update; omit on create.",
      expectedVersion: "Current resource version, required on update.",
      idempotencyKey: "Required for actual create; reuse on exact retry.",
      dryRun: "Defaults true; use false only for the authorized write.",
    },
    result:
      "Preview returns valid/executed and a resource-specific preview. Goal, funnel, saved_filter and annotation return changed fields with before/after, current version for updates and versionReserved=false. Long values may be represented as {truncated,jsonPrefix,jsonLength}; fetch the full definition rather than executing a truncated prefix. Configuration-only validation does not reserve uniqueness or an idempotency receipt. Execution returns saved resource and version. Dashboard layout preview is not actual data execution.",
    limitations: ["Dry run does not reserve the resource/version."],
  },
  delete_resource: {
    useCases: [
      "Remove a known analysis resource after reviewing its identity and impact.",
    ],
    parameters: {
      subject: "Match resource ownership.",
      type: "Analysis resource type only.",
      id: "Exact target.",
      confirmId: "Omit for preview; match id for execution.",
      expectedVersion: "Current preview version for execution.",
    },
    result:
      "Preview contains target and version. OAuth goal/funnel previews also return a bounded visible dashboard reference sample; saved filters have no persisted dashboard ID reference. Review references before confirming. Execution reports deletion or archival, with no cascade or reservation.",
    limitations: ["No site/team deletion through this tool."],
  },
  create_site: {
    useCases: [
      "Provision an independent site in a team the connection can manage.",
    ],
    parameters: {
      teamId: "Discover a whole-team grant with owner/admin rights.",
      data: "Web project name/domain and supported sharing options; omit type or set web. A valid domain is required.",
      idempotencyKey: "Required for actual creation; stable across retries.",
      dryRun: "Defaults true.",
    },
    result:
      "Preview contains normalized creation metadata; execution returns data and version.",
    limitations: [
      "Site-only grants cannot create sites, including grants covering all currently existing sites. MCP cannot delete sites.",
    ],
  },
  update_site: {
    useCases: ["Change name/domain/public sharing of an existing site."],
    parameters: {
      subject: "Authorized site.",
      id: "Must match subject.id.",
      expectedVersion: "Version from get_resource(includeConfig=true).",
      data: "Metadata patch only. Type is immutable; omit domain to keep it, and never clear it.",
      dryRun: "Defaults true.",
    },
    result:
      "Preview lists changed fields and old/new values; execution reads back saved metadata.",
    limitations: ["Tracking settings are edited separately."],
  },
  update_site_settings: {
    useCases: ["Change tracking, privacy or blocking policy."],
    parameters: {
      subject: "Authorized site.",
      id: "Must match subject.id.",
      type: "tracking/privacy/blocking.",
      expectedVersion: "Shared current tracking_settings version.",
      data: "Patch fields from the selected subtype schema; rule lists replace supplied fields.",
      dryRun: "Defaults true.",
    },
    result:
      "Preview reports normalized changed settings; execution returns updated settings and version.",
    limitations: [
      "KV version checks are best effort. Privacy euMode and trackingStrength are coupled: euMode=true sets weak, euMode=false transitions weak to smart without changing smart or strong, and conflicting euMode/trackingStrength pairs are rejected. visitorTokenMode and dataRetentionDays are deprecated legacy fields; D1 traffic retention is indefinite.",
    ],
  },
  get_tracking_setup: {
    useCases: ["Retrieve actual supported installation instructions."],
    parameters: {
      subject: "Authorized site.",
    },
    result: "data includes supported script type, source and snippet.",
    limitations: ["Does not install code on a website or send traffic."],
  },
  verify_tracking: {
    useCases: ["Check configuration and recent collection evidence."],
    parameters: {
      subject: "Authorized site.",
    },
    result:
      "configuration, recentAnalyticsStatus, recentAnalytics, clientInstallation and testTrafficSent. Analytics evidence requires additional analysis:read.",
    limitations: ["Recent traffic is not proof of client installation."],
  },
  search_records: {
    useCases: [
      "Find permitted event, order, visitor or session records for a specific investigation.",
    ],
    parameters: {
      subject: "Authorized site.",
      type: "event, order, visitor or session.",
      currency:
        "Orders only: those in one ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Orders only: also return each amount converted to this ISO 4217 currency.",
      refundStatus: "Orders only: none, partial or full.",
      link: "Orders only: visit, direct, missing or none, as in the link of an order.",
      search: "Orders only: part of the order ID.",
      filter:
        "Optional shared DSL, inline or saved filter for orders, standalone event search or sessionPath, where it selects whole sessions. Applied before pagination. Saved filters require analysis:read; payload predicates require event_schema:read as well as analytics_detail:read.",
      eventKey:
        "Optional stable custom:<name> or system:<name> selector for standalone event search.",
      includeRelated:
        "Optional. With journey:read, return authorized anonymous relationship IDs; absent relationships are null.",
      funnelStage:
        "For a visitor or session list, use {funnelId, stepId, outcome: reached|unconverted_in_range}. Requires analysis:read, journey:read and analytics_detail:read. The record type must match the funnel progression scope.",
      sessionPath:
        "Sessions only: those behind a session_paths report. Its params without limit and includeFlows, and optionally at:{step,node} for one place as in flows (node null: the path is over before the step) or path:{steps,more} for exactly one of its paths. Use the timeRange and filter of the report. Not together with relatedTo or funnelStage.",
      timeRange:
        "Required; maximum seven days, or 366 for orders and with sessionPath.",
      relatedTo:
        "Optional {type:visitor|session,id}. Use only visitor→session, visitor→event, or session→event; other combinations are rejected.",
      page: "page.limit 1–100 (default 20) and page.cursor from pagination.nextCursor.",
    },
    result:
      "data array, pagination and range. Standalone event rows expose eventId/eventName/occurredAt. Related events, newest first, expose id/kind/eventName/occurredAt/pathname, where kind=pageview is a page view and custom any other event. Visitors expose visitorId/firstSeenAt/lastSeenAt/sessions/views and referrerHost of their first page in the range and country/deviceType of their latest; sessions expose sessionId/startedAt/endedAt/durationMs/views/events and entryPath/referrerHost/country/deviceType of their first page. Unknown values are null, as is the referrerHost of a direct visit. Orders, newest first, expose eventId/orderId/occurredAt/currency/exponent/amountMinor/refundedMinor (all refunds so far)/kind/link/channel/referrer/campaign/device and, with convertTo, converted (null without a rate); amounts are text in minor units. Use actual returned IDs and range.",
    limitations: [
      "Visitor/session/related activity requires journey:read. Paths have no query string or fragment. Record identities are pseudonymous. Funnel stages use ordered progression. unconverted_in_range means the preceding step was reached but this step was not reached in the report; it does not distinguish expired from still-pending journeys.",
    ],
  },
  get_record: {
    useCases: [
      "Read one known permitted event, page view, session or visitor summary.",
    ],
    parameters: {
      subject: "Authorized site.",
      type: "Match the searched record type; event also for a page view of a related list.",
      includeRelated:
        "Optional; requires journey:read. Includes anonymous session and visitor IDs for an event or visitor ID for a session when present.",
      id: "Returned record ID.",
      timeRange: "Use the same resolved range, maximum seven days.",
    },
    result:
      "data record summary and resolved range. Event details include the event name and, with journey:read, the pathname. Visitors and sessions have the fields of search_records, for their activity in the range. includeRelated adds anonymous IDs only. Real identity, city, query strings, full referrer addresses and payload are never returned.",
    limitations: ["Do not identify pseudonymous visitors."],
  },
  query_system: {
    useCases: [
      "Inspect aggregate scheduled task performance and locate recent task runs.",
    ],
    parameters: {
      type: "tasks or task_runs.",
      taskKey: "Optional filter for task_runs.",
      status: "Optional run status filter.",
      limit: "Run page size 1–100, default 20; applies to task_runs only.",
      cursor: "Continuation for the same run filters.",
    },
    result:
      "Task performance data or data array with pagination and run identifiers.",
    limitations: [
      "Requires system:read and actual system administrator access.",
    ],
  },
  get_system_detail: {
    useCases: ["Read the status and timing of one scheduled system task run."],
    parameters: {
      type: "task_run.",
      id: "Run ID from query_system.",
    },
    result:
      "data includes task_key, status, started_at_ms, finished_at_ms, duration_ms and reason_category.",
    limitations: [
      "No private logs or error messages. Status alone cannot prove root cause.",
    ],
  },
} satisfies Record<Tool, ToolDetail>;

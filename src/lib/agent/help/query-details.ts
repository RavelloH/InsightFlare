import type { QueryType } from "@/lib/mcp/analytics";

type QueryDetail = {
  parameters: Record<string, string>;
  resultFields: Record<string, string>;
  interpretation: string[];
  withCompareTo?: Omit<QueryDetail, "withCompareTo">;
};
const COMPARED_METRICS =
  "1–6 metrics: views, visitors, sessions, events, bounceRate, avgDurationMs.";
const COMPARED_FIELDS = {
  "data.current": "Selected metric values of timeRange.",
  "data.reference": "Selected metric values of compareTo.",
  "data.change": "Per metric absolute and relative deltas.",
  "meta.referenceRange": "Actual reference time window.",
};
const COMPARED_NOTES = [
  "Relative change is a ratio; +0.2 means +20%. Nonzero current over zero reference has undefined relative change (null). Do not describe growth from zero as infinite.",
  "Rates are ratios, average duration is ms. Compare same filters and scope when investigating time changes.",
];
const COMPARED_LIST_PARAMETERS = {
  metrics: "views, sessions and visitors; default all three.",
  sort: "Optional {by, direction}. by is current.<metric>, reference.<metric>, change.<metric>.absolute, change.<metric>.relative or key, the name of the row; default change.views.absolute descending, the largest gains first.",
  cursor: "Continue with the same params, ranges and filters.",
};
const COMPARED_LIST_NOTES = [
  "Rows of either range are listed. A 0 is a counted zero, not a row beyond the limit. A row that the reference does not have has a null relative change, and null sorts last in either direction.",
  "A page of rows is not exhaustive: sort with direction asc for the largest losses. Do not sum distinct visitors or sessions over rows.",
];
const GOAL_EXPRESSION =
  'Instead of goalId: filter DSL for single visits or events, such as event.name eq "signup". It is not saved; event.payload may require more permissions.';
export const queryDetails = {
  "traffic.summary": {
    parameters: {},
    resultFields: {
      "data.current":
        "Raw aggregate metrics: views, sessions, visitors, bounces, totalDurationMs, durationViews.",
    },
    interpretation: [
      "Compute bounce rate as bounces/sessions, duration per session as totalDurationMs/sessions, and pages per session as views/sessions. When sessions is zero, these ratios are undefined, not zero.",
      "Team counts sum site-level distinct counts. Check meta.approximateVisitors rather than assuming exact UV.",
    ],
    withCompareTo: {
      parameters: { metrics: COMPARED_METRICS },
      resultFields: COMPARED_FIELDS,
      interpretation: COMPARED_NOTES,
    },
  },
  "traffic.timeseries": {
    parameters: {
      interval:
        "hour/day/week/month; default day. Hour requires a range of at most 31 days.",
    },
    resultFields: {
      "data.interval": "Actual calendar interval.",
      "data.points[]":
        "Bucket, timestampMs (epoch milliseconds), and raw aggregate counts/duration.",
    },
    interpretation: [
      "Distinct sessions and visitors across buckets can overlap; query traffic.summary for the whole-range total.",
    ],
    withCompareTo: {
      parameters: {
        metrics: COMPARED_METRICS,
        interval: "hour/day/week/month; default day.",
      },
      resultFields: {
        ...COMPARED_FIELDS,
        "data.trend":
          "Interval and aligned points. Each side includes calendar bounds, clipped effectiveFromMs/effectiveToMs, and partial.",
      },
      interpretation: COMPARED_NOTES,
    },
  },
  "traffic.sites": {
    parameters: {
      limit: "Page size, 1–100; default 20.",
      cursor: "Use the previous page's nextCursor with unchanged query inputs.",
      interval: "Optional hour/day/week/month. Omit to avoid trend work.",
    },
    resultFields: {
      "data.items[]":
        "Site ID, site metadata, metrics, optional trend, lastEventAtMs.",
      "data.pagination": "Continuation and returned row count.",
    },
    interpretation: [
      "A site absent from the current page may be on a later page; do not equate the page with the complete team.",
    ],
  },
  "performance.breakdown": {
    parameters: {
      dimension: "geo.country or page.path.",
      metric: "ttfb/fcp/lcp/cls/inp.",
      limit: "Page size, default 20.",
      cursor: "Continuation with same metric, filters and range.",
    },
    resultFields: {
      "data.items[]":
        "Country or page path key/label, views, avg, p50, p75, p95 and samples.",
      "data.metric": "Selected web vital.",
      "data.pagination": "Continuation where present.",
    },
    interpretation: [
      "Compare p75 with p75, not mean or p95. CLS is unitless; other vitals use ms. Low samples make rankings unstable. Null means no statistic, not good performance.",
    ],
  },
  "traffic.pages": {
    parameters: {
      limit: "Page size, default 20.",
      cursor: "Continue using the original range/filter.",
    },
    resultFields: {
      "data.items[]":
        "pathname, query, hash, views and sessions, as exposed by the MCP audience.",
      "data.pagination": "Returned count and nextCursor.",
    },
    interpretation: [
      "Use pathname to compare page paths. Do not assume a full URL, unique visitors or dwell time is returned.",
    ],
    withCompareTo: {
      parameters: { ...COMPARED_LIST_PARAMETERS },
      resultFields: {
        "data.items[]":
          "pathname, current/reference metric projections and per-metric change.",
        "data.pagination": "Continuation.",
      },
      interpretation: COMPARED_LIST_NOTES,
    },
  },
  "traffic.referrers": {
    parameters: {
      sort: "views or visitors; default views.",
      direction: "asc or desc; default desc.",
      search: "Optional text search, maximum 96 characters.",
      limit: "Page size, default 20.",
      cursor: "Same search/sort/range/filter continuation.",
    },
    resultFields: {
      "data.items[]": "Referrer, views, sessions and visitors.",
      "data.pagination": "Continuation.",
    },
    interpretation: [
      "MCP does not request full referring URLs. Referrer classification may be incomplete and is not an attribution model.",
    ],
    withCompareTo: {
      parameters: {
        ...COMPARED_LIST_PARAMETERS,
        search: "Optional text search, maximum 96 characters.",
      },
      resultFields: {
        "data.items[]":
          'referrer ("" without one), current/reference metric projections and per-metric change.',
        "data.pagination": "Continuation.",
      },
      interpretation: COMPARED_LIST_NOTES,
    },
  },
  filter_values: {
    parameters: {
      field: "A supported discoverable filter field.",
      search: "Optional candidate text search.",
      limit: "Page size, default 20.",
      cursor: "Continue same field and search.",
    },
    resultFields: {
      "data.field": "Field being explored.",
      "data.data.items[]": "Typed value, label and occurrence count.",
      "data.data.pagination": "Continuation for candidate values.",
    },
    interpretation: [
      "Use value (not display label) in the filter. Occurrences are not necessarily unique visitors.",
    ],
  },
  explore: {
    parameters: {
      source:
        "Required: visit, event, session or visitor. Select the corresponding schema branch.",
      grain:
        "Visit, Session and Visitor each use their own grain; Event uses event or linked visit grain. Linked Visit grain permits only Visit dimensions, visit/session/visitor counts or distinct Visit fields.",
      eventTargets:
        "Event source only: optional 1–50 observed eventKey strings, bare ordinary event names or {system:true,name} for a registered system event. Tagged keys are normalized only by Explore.",
      measures:
        "Named measures for the source. Choose 1–5 measures and statistics combined. Supply measures: [] for a statistics-only query.",
      statistics:
        "Optional {id,operation,field,...} projections on numeric facts. Visit supports durationMs; Session and Visitor also support their view, event and session counts; Event grain supports authorized numeric payload fields, not linked Visit grain. Use capability listing for arguments, constraints and examples.",
      statisticRollup:
        'Event statistics only: optional {by:"visitor",operation:count|sum|avg|min|max}. Each visitor\'s values in a group are reduced first, then every statistic runs across those per-visitor values.',
      dimensions:
        "At most three named dimensions supported by the source and permission-aware capability list. IDs must not collide with measures or statistics.",
      interval:
        "Specify exactly when a time dimension is requested: visitedAt, occurredAt, startedAt, firstSeenAt or lastSeenAt, according to source.",
      page: "Optional limit 1–100 (default 50); pass the returned cursor unchanged with the same query.",
      sort: "Optional declared dimension, measure or scalar statistic ID and asc/desc; not a distribution.",
      comparison:
        "Optional explicit reference time range and comparison parameters from the schema; bounded first-page query, incompatible with cursor continuation.",
    },
    resultFields: {
      "data.source": "Visit, Event, Session or Visitor rows.",
      "data.columns[]":
        "Declared IDs, roles, types, units and nullability. Scalar statistics also declare their statistic operation.",
      "data.rows[]":
        "Stable row key, dimensions keyed by column ID as {kind:value,value} / {kind:null} / {kind:missing}, and measures keyed by column ID as number, decimal string or null. Check statistic precision before treating a computed decimal as exact.",
      "data.rows[].statistics":
        "Optional results keyed by statistic ID with value or distribution, sample counts, and precision. Scalar values also appear in measures. Read structured histogram, box, density or CDF values here, not as raw facts.",
      "data.pagination": "Bounded page continuation.",
      "data.comparison": "Optional reference time and reference rows.",
    },
    interpretation: [
      "Source, grain and filter scope are separate. Standalone events do not create visits or sessions. Distinct counts and rates cannot be added across groups.",
      "Visit bounces use qualifying single-visit sessions in the entire unfiltered window; divide by distinct Visit sessions in each group. Empty denominator is null.",
      "Session and Visitor rows are assembled from the Visits and Events inside the window, per site. First and last values are not lifetime ones. Their counts and views add across groups; their averages and rates do not. Filters must select whole rows (scope auto, session or visitor).",
      "Event evidence incurs bounded raw budgets; exceeding the budget is an error, not partial totals. Visit-only queries do not incur Event budgets.",
      "Exact minor-unit text cannot mix currencies. System purchase/refund statistics support first, last and range with an explicit currency group. OAuth payload projections, including both weights and paired fields, require event_schema:read and analytics_detail:read.",
      "One distribution per query. Two-dimensional histograms count real same-fact pairs; contours are not returned. Histogram-derived density and CDF are marked approximations. Do not infer samples, Tukey outliers, or full coverage from missing bins or clipped axes.",
      "Statistics run on bounded authorized facts, not hourly averages. Read valid/null/missing counts and tails; compare periods independently. If execution exceeds budget, narrow time, grouping or bin counts rather than presenting partial totals.",
      "For event.key/source filters use Explore's validate mode rather than generic process_filter. Discover the target capability first. Read filter/event_identity for identity mapping and nested selectors.",
    ],
  },
  "events.timeseries": {
    parameters: {
      interval: "hour/day/week/month; default day.",
    },
    resultFields: {
      "data.interval": "Bucket interval.",
      "data.series[]":
        "Series key, event name, aggregate events/sessions/visitors; may include an Other series.",
      "data.data[]":
        "timestampMs, totalEvents and eventsBySeries keyed by series key.",
    },
    interpretation: [
      "Use totalEvents for total activity; do not double count Other. Events are occurrences, not conversions or visitors.",
    ],
  },
  "events.detail": {
    parameters: {
      eventName:
        "Ordinary event name from a custom: eventKey in events.types. For a system: identity, use Explore eventTargets.",
      interval: "hour/day/week/month; default day.",
    },
    resultFields: {
      "data.eventName": "Selected event name.",
      "data.summary":
        "Events, eventTypes, sessions, visitors, avgEventsPerSession and shareOfAllEvents.",
      "data.trend.data[]": "timestampMs, events and visitors.",
    },
    interpretation: [
      "MCP omits context and breakdowns. Share is a ratio within the returned event population; do not assume a session conversion rate.",
    ],
  },
  "events.types": {
    parameters: {
      limit: "Page size, default 20.",
      cursor: "Continuation for the same range and filters.",
    },
    resultFields: {
      "data.items[]":
        "label (display name), eventKey (stable custom:/system: identity), kind (custom/observation/business), views (event occurrences), sessions and visitors.",
      "data.pagination": "Next page.",
    },
    interpretation: [
      "Do not merge rows with equal labels but different eventKey. Use the observed eventKey for Explore eventTargets; name-only detail/schema queries have a different contract. An absent event may simply not have occurred in the selected range.",
    ],
  },
  "events.fields": {
    parameters: {
      eventName:
        "Optional ordinary event name; omit for the aggregate schema. For a system event, inspect typed payload paths with discovery and use Explore with its system: eventKey.",
      limit: "Page size, default 20.",
      cursor: "Continue identical schema search.",
    },
    resultFields: {
      "data.items[]": "path, valueType, events and occurrences only.",
      "data.pagination": "Continuation.",
    },
    interpretation: [
      "Field paths and types are metadata; this response intentionally omits example values and seen-at timestamps.",
    ],
  },
  "events.field_values": {
    parameters: {
      eventName:
        "Ordinary event name. For a system event, use its system: eventKey in Explore eventTargets.",
      fieldPath: "Exact discovered field path.",
      fieldValueType: "Type reported by events.fields and accepted by schema.",
      search: "Optional candidate search.",
      limit: "Page size, default 20.",
      cursor: "Same event, field, type and search continuation.",
    },
    resultFields: {
      "data.items[]":
        "Permitted aggregate value and event/occurrence counts; inspect actual returned row fields.",
      "data.pagination": "Continuation.",
    },
    interpretation: [
      "Aggregate counts are not individual event payload access. Requires both event_schema:read and analytics_detail:read.",
    ],
  },
  realtime: {
    parameters: {},
    resultFields: {
      "data.activeNow": "Current active visitor estimate.",
      "data.asOf": "Captured time in epoch milliseconds.",
      "meta.capturedAtMs": "Query capture time.",
    },
    interpretation: [
      "Do not supply a filter or explicit non-auto scope. Realtime ignores timeRange in all modes. observationWindowMs gives the active-visitor lookback, not the age of the underlying data. resolvedRange is intentionally omitted.",
    ],
  },
  "realtime.events": {
    parameters: { limit: "Number of live events, 1–100, default 20." },
    resultFields: {
      "data.items": "Event type, kind, name and timestamp.",
      "data.asOf": "Observation snapshot time in epoch milliseconds.",
    },
    interpretation: [
      "Historical time ranges, filters and explicit non-auto scope do not apply.",
    ],
  },
  "realtime.visitors": {
    parameters: {
      limit:
        "Maximum number of active visit observations sampled before deduplication, most recent first. 1–100, default 20.",
    },
    resultFields: {
      "data.items":
        "Pseudonymous visitors with their latest activity in the returned sample.",
      "data.asOf": "Observation snapshot time in epoch milliseconds.",
    },
    interpretation: [
      "The sample may omit active visitors. Report the observation window.",
    ],
  },
  "realtime.sessions": {
    parameters: {
      limit:
        "Maximum number of active visit observations sampled before deduplication, most recent first. 1–100, default 20.",
    },
    resultFields: {
      "data.items": "Pseudonymous session identifiers and observed timestamps.",
      "data.asOf": "Observation snapshot time in epoch milliseconds.",
    },
    interpretation: [
      "Historical time ranges, filters and explicit non-auto scope do not apply.",
    ],
  },
  "traffic.patterns": {
    parameters: {
      basis:
        "report uses the selected reporting time zone. visitor uses each observed visitor's local time zone.",
    },
    resultFields: {
      "data.cells":
        "Tuples of local hour since 1970-01-01, views and sessions.",
      "data.unplaced": "Views and sessions without a usable visitor time zone.",
    },
    interpretation: [
      "A session counts in the hour where it was first seen in the selected observations.",
    ],
  },
  "goal.summary": {
    parameters: {
      goalId: "ID from discover(resourceType=goal); requires analysis:read.",
      expression: GOAL_EXPRESSION,
    },
    resultFields: {
      "data.goal": "Goal definition; null for an expression.",
      "data.summary.sessions": "total, converted, conversionRate for sessions.",
      "data.summary.visitors": "Same metrics for visitors.",
    },
    interpretation: [
      "Choose a denominator explicitly. Rate is 0–1; zero total is no eligible denominator even if the raw rate is 0. A missing/archived goal is not zero conversions.",
    ],
    withCompareTo: {
      parameters: {},
      resultFields: {
        "data.current / data.reference": "The result of each range.",
        "data.change":
          "Absolute and relative deltas of each metric, for sessions and visitors.",
      },
      interpretation: COMPARED_NOTES.slice(0, 1),
    },
  },
  "goal.timeseries": {
    parameters: {
      goalId: "Existing visible goal ID; requires analysis:read.",
      expression: GOAL_EXPRESSION,
      interval: "hour/day/week/month; default day.",
    },
    resultFields: {
      "data.goal": "Goal definition; null for an expression.",
      "data.interval": "Bucket interval.",
      "data.timeseries[]": "timestampMs, sessions and visitors metric triples.",
    },
    interpretation: [
      "Avoid averaging bucket conversion rates without considering denominators; query goal.summary for overall rate.",
    ],
  },
  session_paths: {
    parameters: {
      nodes:
        "What the steps are: pages (default), events or both. Events that are recorded without an action, such as #engagement, are no steps.",
      start:
        "page:/path or event:<event key>, such as event:custom:signup. Paths start at its first occurrence in the session; without it, at the first step.",
      end: "Written like start. Paths end at its first occurrence after the start, and sessions without it have no path; without end, they go to the last step.",
      missed:
        "true: the sessions that do not get from the start to the end instead, up to their last step. Needs end.",
      direction:
        "Which side steps are counted and long paths are kept from: forward (default) from the start, backward from the end. Use backward to see what comes before an end.",
      steps: "Steps to show, 3, 5 (default) or 7.",
      mergeIds:
        "true (default): numbers and UUIDs in paths count as the same page, /orders/:id. false keeps the paths.",
      directories:
        "0 (default), or 1 or 2 to count all pages below the same directories as one: with 1, /blog/a and /blog/b/c are /blog/*.",
      exclude:
        "Up to 20 pages or events that are no steps; what is around them follows each other. Written like start.",
      through:
        "Only sessions at all of these places: [{step,node}], at most one for each step, counted from 1 in the direction. node null: the path is over before this step.",
      limit: "Paths to list, 1–100, default 20. The rest is in other.",
      includeFlows:
        "true: also return the flows from each step to the next one, which can be long.",
    },
    resultFields: {
      "data.totalSessions": "All sessions under the filter.",
      "data.startedSessions":
        "Sessions with the start, whatever comes after it; all sessions without a start.",
      "data.sessions":
        "Sessions with a path. With start and end, sessions / startedSessions is the rate that gets there, or with missed the rate that does not.",
      "data.averageSteps / singleStepSessions / twoStepSessions":
        "Steps per path including those not shown, and paths of one step or of two, which have nothing between start and end.",
      "data.paths[]":
        "steps in the order they happened, more (steps are left out: before the last one if the paths end there, otherwise after it) and sessions. Most sessions first.",
      "data.other": "Number of paths beyond limit and their sessions.",
      "data.flows[]":
        'step, node, next and sessions, over all paths. next is the following step in the direction, null if the path is over. "other" adds up what a step does not name, "more" stands for steps left out before the end.',
    },
    interpretation: [
      "Only what happened in the range counts, so a session across its border has a shorter path. A page seen twice in a row is one step.",
      "The filter selects whole sessions by default. scope=event leaves out the steps that do not match.",
      "A path shows order, not intent or cause.",
    ],
    withCompareTo: {
      parameters: {},
      resultFields: {
        "data.current / data.reference": "The result of each range.",
        "data.change":
          "Absolute and relative deltas of the session counts and averageSteps, not of the paths.",
      },
      interpretation: [
        "A path that one side does not list may be in its other rather than absent.",
      ],
    },
  },
  funnel: {
    parameters: {
      funnelId: "Existing visible funnel ID.",
    },
    resultFields: {
      "data.funnel":
        "Definition including steps, progressionScope and conversionWindowMs.",
      "data.analysis.steps[]":
        "stepId, index, session/visitor counts and progression count/rates/drop-off.",
      "data.analysis.summary":
        "Total and converted progressions, overall rate, largest drop-off step index.",
    },
    interpretation: [
      "Use progression.count and progressionScope for ordered conversion, not unrelated page views. Distinguish stepConversionRate from conversionRate. Null analysis is unavailable, not a completed zero funnel.",
      "largestDropOffStepIndex identifies the largest absolute dropOffCount. The largest proportional loss can be another step; compare dropOffRate separately.",
    ],
  },
  "revenue.summary": {
    parameters: {
      currency:
        "Only orders in this ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Convert every order to this ISO 4217 currency with the rate of its day. Without it, each currency is reported on its own, whatever currency the site reports in.",
    },
    resultFields: {
      "data.visitors":
        "All visitors under the filter in the range; null if the filter selects single events.",
      "data.currencies[]":
        "currency, exponent, grossMinor, refundsMinor, netMinor, orders, refunds, averageOrderValueMinor, refundRate, buyers (visitors with an order), conversionBuyers (those with an order that is not a renewal), conversionRate (conversionBuyers / visitors), ordersWithoutVisitor (counted as no buyer) and orderLinks.",
      "data.currencies[].orderLinks":
        "Orders by their link to a visitor: visit (a recorded visit), direct (a session, visitor or user ID), missing (a visit ID that was never recorded) or none.",
      "data.diagnostics":
        "Refunds without a purchase, refunds in another currency and orders refunded for more than they cost; null with a filter.",
      "meta.currencyConversion":
        "convertedTo (null without a conversion), originalCurrencies and provisionalRates (recent days still use an earlier rate).",
    },
    interpretation: [
      "Amounts are text in minor units: divide by 10^exponent. Never add amounts of different currencies; use convertTo for one total.",
      "Purchases count at the time of the order and refunds at the time of the refund, so refundRate can exceed 1. A filter selects orders; refunds follow their order.",
      "After a conversion, another currency in the result holds orders without an exchange rate. data_unavailable means that no rates could be read; query without convertTo.",
      "Only purchases and refunds confirmed by the server count, not browser events with a similar name.",
    ],
    withCompareTo: {
      parameters: {},
      resultFields: {
        "data.current / data.reference": "The result of each range.",
        "data.change":
          "Absolute and relative deltas of the visitors and, for each currency, of its values. Absolute amounts are text in minor units.",
      },
      interpretation: [
        "A currency that only one range has is compared with zero.",
      ],
    },
  },
  "revenue.timeseries": {
    parameters: {
      interval: "hour/day/week/month; default day. hour for at most 31 days.",
      currency:
        "Only orders in this ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Convert every order to this ISO 4217 currency with the rate of its day. Without it, each currency is reported on its own, whatever currency the site reports in.",
    },
    resultFields: {
      "data.currencies[]":
        "currency, exponent and the totals grossMinor, refundsMinor, netMinor and orders.",
      "data.currencies[].points[]":
        "timestamp (start of the bucket) and the same amounts and orders, also for buckets without any, plus buyers, conversionBuyers (not counting renewals) and visitors (null if the filter selects single events). People are counted once per bucket and do not add up; conversion rate is conversionBuyers / visitors.",
      "meta.currencyConversion":
        "convertedTo, originalCurrencies and provisionalRates, as in revenue.summary.",
    },
    interpretation: [
      "Amounts are text in minor units: divide by 10^exponent. Never add amounts of different currencies; use convertTo for one total.",
      "The last bucket can still be incomplete. netMinor can be negative in a bucket with refunds of earlier orders.",
    ],
    withCompareTo: {
      parameters: {},
      resultFields: {
        "data.current / data.reference": "The result of each range.",
        "data.change":
          "Deltas of the totals of each currency, not of its points.",
      },
      interpretation: [
        "Buckets of the two ranges are not aligned; compare them by position only if the ranges have the same length.",
      ],
    },
  },
  "revenue.breakdown": {
    parameters: {
      dimension:
        "channel (default), referrer or campaign of the session of the order, country or device of its visit, or kind (order type that the server sent, such as renewal).",
      limit:
        "Values to list for each currency, 1–100, default 20. The rest is in other.",
      currency:
        "Only orders in this ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Convert every order to this ISO 4217 currency with the rate of its day. Without it, each currency is reported on its own, whatever currency the site reports in.",
    },
    resultFields: {
      "data.currencies[].items[]":
        "value, grossMinor, refundsMinor, netMinor, orders and visitors with this value, highest gross first. An empty value means that the session or order has none. visitors is null for kind or if the filter selects single events.",
      "data.currencies[].other":
        "Number and amounts of the values beyond limit.",
      "data.currencies[].unknown":
        "Orders that no recorded session or visit is known for, and refunds without a purchase.",
      "meta.currencyConversion":
        "convertedTo, originalCurrencies and provisionalRates, as in revenue.summary.",
    },
    interpretation: [
      "Amounts are text in minor units: divide by 10^exponent. Never add amounts of different currencies; use convertTo for one total.",
      "The source is that of the session that ordered. Use attribution.report with a purchase conversion to credit earlier sessions as well.",
    ],
    withCompareTo: {
      parameters: {},
      resultFields: {
        "data.current / data.reference": "The result of each range.",
        "data.change.currencies[].items[]":
          "value and change with the deltas of its amounts and orders; change is null if one range has the value only within other.",
      },
      interpretation: [
        "Raise limit if a change is null. Read data.current and data.reference for other and unknown.",
      ],
    },
  },
  "attribution.report": {
    parameters: {
      conversion:
        'One of {kind:"purchase",includeRenewals?}, {kind:"event",eventKey}, {kind:"page",path}, {kind:"goal",goalId} or {kind:"filter",expression}. The expression is filter DSL for single visits or events, such as event.name eq "signup" AND event.payload("/plan") eq "pro", and is not saved. A goal requires analysis:read; event.payload may require more permissions.',
      dimension:
        "A property of the first visit of each session: channel, referrer_site (referrer with the domains of a known site in one, such as bing.com for cn.bing.com), referrer (host), platform (ad platform), landing (path), source/medium/campaign/term/content (UTM values), country or device; default channel.",
      counting:
        "visitor (once per visitor, default), session (once per session) or every (each occurrence). Purchases always count one by one.",
      lookbackDays: "7, 30 or 90 days before each conversion; default 30.",
      currency:
        "Purchases only: orders in this ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Purchases only: convert every order to this ISO 4217 currency with the rate of its day. Without it, there is a group for each currency, whatever currency the site reports in.",
      models:
        "Any of last_non_direct (default), last, first and linear. The first one orders the items.",
      creditedTo:
        'Optional {dimension,value}: only what each model credits to sessions with this value, to combine two dimensions. For example {dimension:"channel",value:"organic_search"} with dimension=landing shows where search visitors entered. "" selects an empty value. Totals of the group still cover all conversions.',
      limit:
        "Largest values to keep, 1–100, default 20; for purchases by conversions, gross and net each. The rest is in other.",
    },
    resultFields: {
      "data.visitors":
        "All visitors under the filter in the range; null if the filter selects single events.",
      "data.groups[]":
        "One per currency for purchases, otherwise a single one; empty without conversions. Has conversions, convertedVisitors, conversionRate, attributed, averageSessions and averageDelayMs (first session to conversion).",
      "data.groups[].items[]":
        "value and credits per model, for values that a chosen model credits. An empty value means that the session has none, for example no referrer.",
      "data.groups[].other": "Number and credits of the values beyond limit.",
      "data.groups[].unattributed":
        "Credits without a known session. Direct visits are attributed.",
      "meta.currencyConversion":
        "For purchases: convertedTo, originalCurrencies and provisionalRates, as in revenue.summary.",
    },
    interpretation: [
      "The filter and time range select conversions. The sessions before them count even if they do not match or began earlier.",
      "conversionRate is convertedVisitors / visitors of the whole site. For the rate among visitors of a page or event, filter by it with scope=visitor; use a funnel if the order matters. Do not divide credits by the visitors of a channel, which are a different group.",
      "channel and referrer can differ: a visit with utm_source=chatgpt.com and no referrer has the channel ai_assistant and an empty referrer.",
      "Amounts are text in minor units of the currency. Refunds count for their order, whenever they happened.",
    ],
    withCompareTo: {
      parameters: {},
      resultFields: {
        "data.current / data.reference": "The result of each range.",
        "data.change":
          "Absolute and relative deltas of the visitors and of the totals of each group, not of its items. Absolute amounts are text in minor units.",
      },
      interpretation: [
        "Each range lists its own largest values: a value that one side does not list may be in its other rather than absent.",
      ],
    },
  },
  "attribution.paths": {
    parameters: {
      conversion:
        'One of {kind:"purchase",includeRenewals?}, {kind:"event",eventKey}, {kind:"page",path}, {kind:"goal",goalId} or {kind:"filter",expression}. The expression is filter DSL for single visits or events, such as event.name eq "signup" AND event.payload("/plan") eq "pro", and is not saved. A goal requires analysis:read; event.payload may require more permissions.',
      dimension:
        "A property of the first visit of each session: channel, referrer_site (referrer with the domains of a known site in one, such as bing.com for cn.bing.com), referrer (host), platform (ad platform), landing (path), source/medium/campaign/term/content (UTM values), country or device; default channel.",
      counting:
        "visitor (once per visitor, default), session (once per session) or every (each occurrence). Purchases always count one by one.",
      lookbackDays: "7, 30 or 90 days before each conversion; default 30.",
      currency:
        "Purchases only: orders in this ISO 4217 currency. Not together with convertTo.",
      convertTo:
        "Purchases only: convert every order to this ISO 4217 currency with the rate of its day. Without it, there is a group for each currency, whatever currency the site reports in.",
      limit:
        "Largest paths to keep, 1–100, default 20; for purchases by conversions, gross and net each. The rest is in other.",
    },
    resultFields: {
      "data.groups[].paths[]":
        "steps are the values of the last four sessions, oldest first, the converting one last; earlier marks more sessions before them. Empty steps mean that no session is known.",
      "data.groups[].other": "Number and totals of the paths beyond limit.",
      "data.groups[].sessions[]":
        "Conversions by the number of sessions. to is exclusive; null means no upper bound.",
      "data.groups[].delays[]":
        "Conversions by the time from the first session, in milliseconds.",
      "meta.currencyConversion":
        "For purchases: convertedTo, originalCurrencies and provisionalRates, as in revenue.summary.",
    },
    interpretation: [
      "A step is a whole session, not a page. Being on a path does not prove influence.",
      "A few slow conversions can raise averageDelayMs far above the typical value; read delays[] as well.",
    ],
  },
  "traffic.channels": {
    parameters: {
      limit: "Maximum rows, 1–100; default 20.",
    },
    resultFields: {
      "data.items[]": "channel, views, sessions and visitors.",
    },
    interpretation: [
      "Top rows may not cover all channels. No cursor in this query type. Do not claim the channel caused a conversion.",
    ],
    withCompareTo: {
      parameters: { ...COMPARED_LIST_PARAMETERS },
      resultFields: {
        "data.items[]":
          "channel, current/reference metric projections and per-metric change.",
        "data.pagination": "Continuation.",
      },
      interpretation: COMPARED_LIST_NOTES,
    },
  },
  retention: {
    parameters: {
      granularity: "day/week/month; default day. Range at most 90 days.",
      startEvent:
        "Event key (custom:<name> or system:<name>) that puts a visitor in a cohort. Without startEvent and returnEvent, cohorts come from page visits; with only one, the other is any event.",
      returnEvent: "Event key that counts as a return.",
      calculation:
        "exact (default) counts a return in the period; onOrAfter counts one in the period or later, up to the end of the range, so earlier cohorts are followed longer.",
    },
    resultFields: {
      "data.granularity": "Cohort interval.",
      "data.cohorts[]":
        "Bucket, cohort size, periods with index, visitors and rate, and cohort observation bounds.",
      "data.observation":
        "Observation cutoff in epoch milliseconds and whether bucket planning was truncated.",
    },
    interpretation: [
      "A missing period inside completePeriods means no observed returns, not missing data. Do not read partialPeriods or unobserved future periods as complete. Rate uses cohort denominator.",
    ],
  },
  "performance.summary": {
    parameters: {},
    resultFields: {
      "data.metrics": "Metric keys mapped to avg/p50/p75/p95/samples.",
    },
    interpretation: [
      "Use sample counts and the same statistic. Latency metrics are ms and CLS is dimensionless. Missing sample statistic is null.",
    ],
  },
  "performance.timeseries": {
    parameters: { interval: "hour/day/week/month; default day." },
    resultFields: {
      "data.series":
        "Metric keys mapped to timestamp and statistic/sample rows.",
      "data.interval": "Actual trend interval.",
    },
    interpretation: [
      "Use sample counts and the same statistic. Latency metrics are ms and CLS is dimensionless. Missing sample statistic is null.",
    ],
  },
  "events.summary": {
    parameters: {},
    resultFields: {
      "data.events": "Event occurrence count.",
      "data.eventTypes": "Distinct event type count.",
      "data.sessions": "Sessions containing events.",
      "data.visitors": "Visitors containing events.",
      "data.avgEventsPerSession": "Mean events per event session.",
    },
    interpretation: [
      "This is a summary projection, not raw event rows. Use events.types for names and events.detail for one event.",
    ],
  },
  "traffic.breakdown": {
    parameters: {
      dimension:
        "Supported field ID; discover dimension and check target availability.",
      limit: "Page size, default 20.",
      cursor: "Continue the same dimension and query.",
    },
    resultFields: {
      "data.items[]": "Stable key, label, views, sessions and visitors.",
      "data.pagination": "Continuation if present.",
    },
    interpretation: [
      "Use keys for matching; display labels need not be unique. Counts may overlap; a top-N breakdown is not automatically a complete distribution.",
    ],
    withCompareTo: {
      parameters: {
        metrics:
          "views, sessions and visitors only; rows contain the selected counts.",
        sort: "Optional {by, direction}. Sort by current/reference counts, absolute/relative change, or key; default current.views descending.",
      },
      resultFields: {
        "data.items[]":
          "Stable key, label, current/reference metric projections and per-metric change.",
        "data.complete":
          "Whether the underlying computation is complete; pagination.hasMore may still be true.",
      },
      interpretation: [
        "Choose change.<metric>.absolute or change.<metric>.relative to rank changes. Null sort values stay last in either direction. A limited page is not exhaustive.",
        "Do not sum UV/session distinct counts or infer causality.",
      ],
    },
  },
  "traffic.cross_breakdown": {
    parameters: {
      primaryDimension: "First supported dimension.",
      secondaryDimension: "Different second supported dimension.",
      primaryLimit: "1–20, default 10.",
      secondaryLimit: "1–10, default 5.",
    },
    resultFields: {
      "data.columns[]": "Secondary dimension headers and aggregate metrics.",
      "data.rows[]":
        "Primary dimension row metrics and cells for combinations.",
      "data.totalVisitors": "Returned aggregate visitor count.",
    },
    interpretation: [
      "Limits are independent top-N bounds; omitted combinations are not zeros. Do not add distinct visitors across cells.",
    ],
  },
} satisfies Record<QueryType, QueryDetail>;

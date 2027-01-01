import { z } from "zod";

import {
  dashboardCanvasV2Example,
  dashboardTemplateExample,
} from "@/lib/agent/help/dashboard-example";
import { resourceDetails } from "@/lib/agent/help/resource-details";
import {
  CANVAS_FORMULA_BINARY_OPERATORS,
  CANVAS_FORMULA_FUNCTIONS,
  CANVAS_FORMULA_LIMITS,
} from "@/lib/analytics/canvas-formula";
import {
  CANVAS_TRANSFORM_LIMITS,
  canvasTransformSchema,
} from "@/lib/analytics/canvas-transforms-schema";
import { resolveCanvasUnit } from "@/lib/analytics/canvas-units";
import {
  CALCULATED_DEFINITION_ID,
  CALCULATED_FORMATS,
  calculatedParamsSchema,
  FORMULA_PRESETS,
  MAX_FORMULA_DEPTH,
  MAX_FORMULA_LENGTH,
  MAX_FORMULA_NODES,
  OPERAND_KEYS,
} from "@/lib/custom-dashboards/calc/formula";
import {
  DASHBOARD_LIMITS,
  dashboardLayoutSchema,
  slotSchema,
} from "@/lib/custom-dashboards/contract/config";
import {
  CANVAS_CONFIG_LIMITS,
  DASHBOARD_CONFIG_VERSION_V2,
  dashboardQueryV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { DATA_DEFINITIONS } from "@/lib/custom-dashboards/contract/definitions";
import {
  BASE_LAYOUT_COLUMNS,
  CARD_SIZE_SPANS,
  LAYOUT_COLUMN_COUNTS,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  CANVAS_RENDER_LIMITS,
  P3_PRESETS,
  presetVisualizationSchema,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { VISUALIZATIONS } from "@/lib/custom-dashboards/contract/visualizations";
import {
  DEFAULT_BACKFILL_ROWS,
  DEFAULT_COLUMN_BREAKPOINTS,
} from "@/lib/custom-dashboards/layout/solver";
import {
  describeCardPresets,
  describeDashboardTemplates,
} from "@/lib/custom-dashboards/presets/catalog";
import {
  CARD_DATA_LIMITS,
  describeCardDefinition,
} from "@/lib/custom-dashboards/server/card-data-capabilities";
import {
  FILTER_DSL_EXAMPLES,
  FILTER_DSL_MAX_LENGTH,
  FILTER_DSL_OPERATOR_IDS,
  FILTER_DSL_SYNTAX,
  FILTER_DSL_VERSION,
} from "@/lib/filter-contract/filter-dsl";
import type { Tool } from "@/lib/mcp/analytics";

type Depth = "brief" | "full" | "schema";
type Topic = {
  id: string;
  summary: string;
  tools: Tool[];
  requires?: Tool;
  items?: string[];
};
export const helpTopics: Topic[] = [
  {
    id: "skills",
    summary: "Task-oriented workflows for MCP and API agents.",
    tools: ["get_help"],
  },
  {
    id: "getting_started",
    summary: "Connect and discover resources before acting.",
    tools: ["get_context", "discover", "get_help"],
  },
  {
    id: "query",
    summary: "Analytics query types, inputs and results.",
    tools: ["query", "query_batch"],
  },
  {
    id: "resources",
    summary: "Analysis resources and their lifecycle.",
    tools: ["get_resource", "save_resource", "delete_resource"],
    requires: "get_resource",
    items: [
      "goal",
      "funnel",
      "saved_filter",
      "annotation",
      "dashboard",
      "custom_analysis",
      "insight",
      "notification_rule",
      "site",
      "project",
      "tracking_settings",
    ],
  },
  {
    id: "dashboard",
    summary: "Dashboard composition, binding and layout.",
    tools: ["get_resource", "save_resource"],
    requires: "get_resource",
    items: [
      "templates",
      "card_presets",
      "layout",
      "definitions",
      "editing",
      "canvas_v2",
      "transforms",
      "examples",
      "data",
      "v1",
    ],
  },
  {
    id: "filter",
    summary: "Filter syntax, validation and scope.",
    tools: ["process_filter", "query"],
    items: ["syntax", "operators", "scope", "examples", "event_identity"],
  },
  {
    id: "tracking",
    summary: "Tracking setup and configuration.",
    tools: ["get_tracking_setup", "verify_tracking", "update_site_settings"],
    requires: "get_tracking_setup",
    items: ["installation", "tracking", "privacy", "blocking"],
  },
  {
    id: "records",
    summary: "Event, order, visitor and session records.",
    tools: ["search_records", "get_record"],
    requires: "search_records",
  },
  {
    id: "system",
    summary: "Scheduled task runs: status, duration and failure impact.",
    tools: ["query_system", "get_system_detail"],
    requires: "query_system",
  },
  {
    id: "authorization",
    summary: "Connection permissions and resource access.",
    tools: ["get_context", "discover"],
  },
  {
    id: "mutations",
    summary: "Preview, idempotency, versions and deletion.",
    tools: [
      "save_resource",
      "delete_resource",
      "create_site",
      "update_site",
      "update_site_settings",
    ],
    items: ["dry-run", "idempotency", "versioning", "deletion", "references"],
  },
  {
    id: "time_ranges",
    summary: "Time zones and interval boundaries.",
    tools: ["query", "search_records"],
  },
  {
    id: "pagination",
    summary: "Cursor continuation and completeness.",
    tools: ["discover", "query", "search_records"],
  },
  {
    id: "metrics",
    summary: "Statistical interpretation and aggregation.",
    tools: ["query", "query_batch"],
  },
  {
    id: "errors",
    summary: "Recover from invalid input and stale state.",
    tools: ["get_help", "query", "save_resource"],
  },
];
const resourceNotes: Record<string, string[]> = {
  goal: [
    "A goal defines a conversion condition. Discover and read its definition before querying type=goal.",
    "Use save_resource with a site subject and a valid filter DSL. Use the current version for update. Verify the conversion basis before comparing rates.",
  ],
  funnel: [
    "A funnel defines ordered conversion steps. Read its configuration to interpret the conversion window and drop-off.",
    "Use a site subject; discover existing funnel definitions before running query(type=funnel).",
  ],
  saved_filter: [
    "A saved filter is a reusable filter definition with visibility and scope preference.",
    "Validate DSL with process_filter first. Reference it by ID only when the identity can read it.",
  ],
  annotation: [
    "An annotation is a site-level time marker for explaining analysis context; it does not itself change traffic counts.",
    "Read the current definition and version before changing it.",
  ],
  insight: ["An insight is an automatically detected change on one site."],
  custom_analysis: [
    "An editable project Canvas. Each query addresses that project. All edits require analysis:write and the existing project permission.",
  ],
  notification_rule: [
    "Notification rule reads require whole-team management access.",
  ],
  dashboard: [
    "Use a personal or team subject. The subject fixes ownership context; all bound data sources must be accessible.",
    "Start a dashboard from dashboard/templates and dashboard/card_presets. Read dashboard/canvas_v2 and dashboard/definitions only for cards you write yourself. Use the current revision for updates.",
  ],
  site: [
    "Use a matching site subject and ID. includeConfig=true reads metadata and sharing.",
    "Create using a whole-team grant and owner/admin role. MCP does not support site deletion.",
  ],
  project: [
    "A Web project uses the existing site ID for analytics. Discover projects within a team to inspect type, stable private slug and domain; a null domain is historical data requiring repair.",
    "Only Web creation is supported. Type is read-only and domain cannot be cleared. Private slug is independent of domain and public sharing slug.",
  ],
  tracking_settings: [
    "Read with a matching site ID. The shared version covers tracking, privacy and blocking.",
    "Use update_site_settings to edit only supported fields. KV version checks are best effort, not atomic.",
  ],
};
const sharedNotes: Record<string, string[]> = {
  getting_started: [
    "Call get_context to inspect the connection, then discover sites or teams. Use their returned IDs, never names guessed as IDs.",
    "Use get_help for exact contracts and choose a query or resource workflow. Verify mutations by reading back the result.",
  ],
  filter: [
    'Use process_filter to validate a DSL expression before querying. Example: geo.country eq "US". Discover filter_field for permitted fields.',
    "Preserve returned scope when converting. Event, session and visitor scopes change the observations included; do not silently change them. Use query(type=filter_values) for candidate values.",
  ],
  records: [
    "Search within at most seven days, or 366 for orders and the sessions behind session_paths (sessionPath). Use relatedTo for permitted visitor/session activity and get_record with the same resolved range.",
    "These identifiers are pseudonymous. Records exclude sensitive identity fields; do not attempt to identify individuals.",
  ],
  system: [
    "query_system(type=tasks) summarizes scheduled task status and run duration; task_runs lists individual run IDs; get_system_detail reads one run. Task performance here means run duration, not website speed: use query(type=performance) for Web Vitals.",
    "System access requires administrator permissions. Run detail includes a coarse reason category. Error names, messages and logs stay in the admin console.",
  ],
  authorization: [
    "OAuth connection permissions can be edited without reconnecting; explicitly downscoped credentials may remain restricted. Actual access depends on the resource and current role.",
    "Team API keys are created in team management and also work with the REST API under the same permissions. Over MCP they can only read: creating, editing and deleting resources, event and visitor records, personal dashboards and private saved filters need OAuth. OAuth connections work with MCP only, not with the REST API.",
    "API keys are team-scoped. A user with access to some sites does not automatically have whole-team permissions. Never infer administrator access from accessMode=all.",
  ],
  mutations: [
    "Preview writes before executing. Dry run does not reserve a version. Execute create with a unique idempotency key and retry an interrupted create with the same key and payload.",
    "Read the current version before an update; if conflict, reread and review the change. Delete uses a preview followed by matching confirmId and expectedVersion.",
  ],
  time_ranges: [
    "Absolute end is exclusive. Presets use calendar boundaries in the specified IANA time zone; default UTC. Do not replace calendar days with fixed 24-hour durations across DST.",
    "Use the returned effective range when continuing a query. A shared clock is not a database snapshot.",
  ],
  pagination: [
    "Pass the returned cursor unchanged with the same subject, filters, time and parameters. Stop when continuation is absent.",
    "Report truncation or partial traversal; a page is not necessarily the complete population.",
  ],
  metrics: [
    "Views count page views. Distinct visitors and sessions must not be added across time buckets or dimension cells.",
    "Team totals sum site-level counts; do not claim cross-site deduplication. Report units, filters, precision and actual range.",
    "Ratios use combined numerators and denominators, not unweighted averages. A zero denominator is undefined. Compare the same query semantics: Visit Explore bounce eligibility differs from Pages entry bounce rate. avgDurationMs with compareTo is totalDurationMs divided by sessions.",
    "Inspect source and approximateVisitors metadata. Rollup and raw results may have different coverage; never infer data quality from one discrepancy without checking range and scope.",
  ],
  errors: [
    "invalid_input/invalid_params: consult the relevant schema and correct the invalid fields. conflict: fetch the latest version and reassess.",
    "unavailable: inspect accessible resources and permissions without probing hidden IDs. response_too_large: reduce page or batch size. invalid_topic: return to the Help directory.",
    "record_not_found: no visitor, session or event with this id has activity in the selected time range; permissions are not the cause. Use the time range of the list that returned the id.",
    "budget_exceeded: check query_batch budget and per-query execution weights; split the batch and retry failed items only. deadline_exceeded or query_too_expensive: reduce range, dimensions or complexity. Never treat failures as zero values.",
    "temporarily_unavailable: the analytics database is briefly overloaded; neither permissions nor parameters are the cause. Wait at least 15 seconds and repeat the same request, one at a time. It can also be the error of one query_batch item or the code of one dashboard card query; repeat only those. retryable tells whether an unchanged request can succeed later. It is false for an executed update or a confirmed delete, which may already be saved: read the resource first.",
  ],
};
const trackingNotes: Record<string, string[]> = {
  installation: [
    "Get the actual supported script and site ID from get_tracking_setup. Place the returned script in the target site's HTML; use only supported installation methods.",
    "verify_tracking checks configuration and recent aggregate evidence, not the presence of SDK code; it does not generate traffic.",
  ],
  tracking: [
    "Read tracking_settings before patching. Only fields in update_site_settings schema can be written.",
    "allowedDomains replaces the list; keep the primary domain first. Prefer canonical blocking fields for domain/path rules.",
  ],
  privacy: [
    "Read current privacy settings before changing collection behavior. Writable privacy patch fields are respectDoNotTrack, euMode, and trackingStrength (conflicting euMode and trackingStrength values are rejected).",
    "euMode=true sets trackingStrength to weak (daily_server_hash). euMode=false transitions weak to smart (eu_daily_hash_non_eu_local_storage) and leaves smart or strong (persistent_local_storage) unchanged.",
    "respectDoNotTrack covers both Do Not Track and Global Privacy Control and is off by default. visitorTokenMode and dataRetentionDays are deprecated legacy v1 fields; D1 traffic tables are retained indefinitely (trafficRetentionPolicy='indefinite').",
  ],
  blocking: [
    "Query parameter rules need trackQuery on. Updates that would combine them with trackQuery off fail with validation_failed.",
    "Read blocking.fields for canonical rules and source. Each supplied field replaces the complete list. A leading '-' is an allow exception.",
    "The shared KV content version is best effort; dry run does not reserve it.",
  ],
};
export function domainHelp(
  topic: string,
  item: string | undefined,
  depth: Depth,
) {
  const entry = helpTopics.find((t) => t.id === topic);
  if (!entry || (item && !entry.items?.includes(item))) return undefined;
  const related: { topic: string; item?: string; detail?: Depth }[] =
    entry.tools.map((topic) => ({ topic }));
  if (!item && entry.items)
    return {
      summary: entry.summary,
      items: entry.items.map((item) => ({ item, help: { topic, item } })),
      related,
    };
  let notes = sharedNotes[topic] ?? [];
  let facts: object = {};
  if (topic === "resources" && item) {
    notes = [...resourceNotes[item], ...(resourceDetails[item]?.notes ?? [])];
    if (depth === "full") {
      const { notes: _notes, ...detail } = resourceDetails[item];
      facts = {
        ...detail,
        help:
          item === "site" || item === "project"
            ? { topic: "update_site", detail: "schema" }
            : item === "tracking_settings"
              ? { topic: "update_site_settings", detail: "schema" }
              : item === "insight" || item === "notification_rule"
                ? { topic: "get_resource", detail: "schema" }
                : { topic: "save_resource", item, detail: "schema" },
      };
    }
  }
  if (topic === "tracking" && item) notes = trackingNotes[item];
  if (topic === "dashboard") {
    if (item === "canvas_v2") {
      notes = [
        "To add a common card or start a dashboard, use dashboard/card_presets or dashboard/templates; this guide is for cards you write yourself. Inspect the saved layout and resource version first. get_resource(type=dashboard,configVersion=2,includeConfig=true) reads the normalized Canvas config; it does not write a V1 resource or advance its revision. All dashboard reads use Canvas by default.",
        "V2 config contains version, defaults, layout and cards. Each card contains queries, ordered transforms and a visualization. Use a query or transform ID as datasetId and a returned stable column as fieldId. References stay within the card. Author preset bindings to declared roles. For authored spec marks, schema channel names are vocabulary, not promises that every channel works on every mark. The compiler checks allowed/required channels, axes, sizes and the supported native forms before save or dry-run. Data availability and rendering still require separate checks.",
        "Cartesian data layers require X and Y; band/rect also require Y2. Only bar/rect/point/symbol take per-row paint or opacity, and only point/symbol take per-row shape or size. Use an unbound rule/text for scalar references, anchor to an active axis, and use a common typed X and dataset-local fields. For other coordinates use a supported native form or choose the corresponding preset.",
        "Choose fixed with a compatible definitionId/source/shape, explore over one site, selected sites of one team or a whole team with the shared Visit, Event, Session or Visitor definition, or site realtime.active-visitors. The query source identifies the authorized resource; Explore definition.source identifies the facts. Use context and dashboard defaults for scope, filters, time ranges and previous-period comparison instead of duplicating them in the Explore definition.",
        "Authorize each query source and projected field independently. A dataset/field reference does not grant permission. Use only typed visualization options and existing theme roles, not renderer-specific options, arbitrary CSS, SQL or JavaScript.",
        "Do not combine a distribution and scalar in one Canvas Explore dataset: they have different row grains. Use separate queries when both are needed. Inspect completeness, precision, units, null/missing and cursor before reporting a result; do not treat truncated distributions as totals.",
        "Dry-run validates configuration without saving. Include previewCard or previewCards when a data read is needed. Save with the current expectedVersion for an update, either config, or cardEdits and defaults (see dashboard/editing). Saves atomically update config/version/revision. V1 input can still be created or upgraded into V2; a V1 config or V1 card replacement cannot overwrite a saved V2 resource. Do not substitute configVersion for expectedVersion.",
        "Verify one card with get_resource(view=data,cardId,configVersion=2). Use data states for what ran; browser review is separate. The metric example illustrates data bindings and the fixed four-size layout, not validation of every available visualization.",
        "The preset catalog is the structural authoring registry. It is paginated by preset ID; search by ID, category, family or role. Use detail=schema for accepted persisted options; not every option/preset combination is meaningful or verified. Dataset, query, permissions and actual rendering require separate checks.",
      ];
      facts = {
        configVersion: DASHBOARD_CONFIG_VERSION_V2,
        queryKinds: dashboardQueryV2Schema.options.map(
          (query) => query.shape.kind.value,
        ),
        limits: {
          ...CANVAS_CONFIG_LIMITS,
          cards: DASHBOARD_LIMITS.cards,
          uniqueQueries: CARD_DATA_LIMITS.uniqueQueries,
        },
        sizes: CARD_SIZE_SPANS,
        ...(depth === "full"
          ? {
              example: dashboardCanvasV2Example,
              presetCatalogMeaning:
                "Structural preset, role and size registry; no browser acceptance claim.",
              presets: P3_PRESETS,
              renderLimits: CANVAS_RENDER_LIMITS,
            }
          : {}),
        ...(depth === "schema"
          ? {
              preset: z.toJSONSchema(presetVisualizationSchema, {
                io: "input",
              }),
            }
          : {}),
      };
      related.push(
        { topic: "save_resource", item: "dashboard", detail: "schema" },
        { topic: "dashboard", item: "data" },
        { topic: "dashboard", item: "card_presets" },
        { topic: "dashboard", item: "transforms", detail: "full" },
        { topic: "query", item: "explore", detail: "full" },
      );
    } else if (item === "transforms") {
      notes = [
        "Transforms run in order on a card's query results. Each names its inputs, and its ID is the datasetId of its output. detail=full explains the computation rules; the exact parameters of one kind are in save_resource item=dashboard_schema_transform_<kind>.",
      ];
      facts = {
        transformKinds: canvasTransformSchema.options.map(
          (option) => option.shape.kind.value,
        ),
        limits: CANVAS_TRANSFORM_LIMITS,
        ...(depth === "brief"
          ? {}
          : {
              computation: {
                formula: {
                  functions: CANVAS_FORMULA_FUNCTIONS,
                  binaryOperators: Object.keys(CANVAS_FORMULA_BINARY_OPERATORS),
                  limits: CANVAS_FORMULA_LIMITS,
                },
                unitExamples: [
                  "ratio",
                  "percent",
                  "ms",
                  "s",
                  "min",
                  "B",
                  "kB",
                  "KiB",
                  "MiB/s",
                  "Mbps",
                  "epoch-ms",
                  "currency-minor:USD",
                  "tokens",
                ].flatMap((id) => {
                  const unit = resolveCanvasUnit(id);
                  return unit
                    ? [
                        {
                          id,
                          dimension: unit.dimension,
                          numerator: unit.numerator.toString(),
                          denominator: unit.denominator.toString(),
                        },
                      ]
                    : [];
                }),
                appendRows:
                  "Union in append mode takes two inputs. Without source they must be distinct branches of one authorized query, with only project, filter or sort before append. To append separate queries or results, set source with as (a new text field) and labels (two different names, left then right); each row then carries the name of its input. Both inputs must be complete with the same report window and matching ordered field IDs, types, units and semantics. Rows from the left branch come first; overlaps appear twice. There is no distinct union, population total or additive measure proof.",
                timePeriods:
                  "gapFill takes one Explore query that has an interval, directly and not after another step. It adds a row for every period of the report window without one, for each series in the result. With missing set to empty, counts and sums are 0 there and averages are null: the query read its whole window, so nothing was recorded. previous, next and linear copy or interpolate neighbouring values; those are estimates and the result is marked approximate. Periods that had not begun are left out. To combine hours into days, weeks or months, group with time {fieldId, interval} on a time key; use sum for additive fields, and ratioOfSums or pooledVariance for averages and spreads. Weeks do not fit into months. Visitors of several periods cannot be added; query the longer interval instead. The window operations cumulativeSum and cumulativeAvg run from the first row; both stay empty after an unknown value.",
                groupSummaries:
                  "Each group summary may carry where (the same mode and predicates as filter). It narrows that summary only: countRows with where counts matching rows, sum with where adds matching values. A group with no match keeps its row, counts 0 and has a null sum or average. weightedAvg needs weightFieldId and returns sum(value * weight) / sum(weight) over rows that have both values; weights must be additive and not negative, and a zero total weight gives null. Weight an average by the count it was calculated from, such as average duration by its number of sessions. ratioOfSums needs denominatorFieldId and returns sum(fieldId) / sum(denominatorFieldId); both must be additive. It is the exact way to combine averages and rates of groups: query sum and count_present of a field for an average, or bounces and sessions of Session rows for a bounce rate. Do not average averages. pooledVariance combines the variance or standard deviation of groups. Its fieldId is that statistic; meanFieldId and weightFieldId are the avg and count_present of the same field from the same query. Distinct counts, medians and percentiles cannot be combined; query them again at the coarser grouping. Counts of a histogram can be summed by bin. Conditions compare result rows, not raw events.",
                sortLimit:
                  "For a sort on one complete result, set params.limit to return its first N rows after all order fields and absent-value policies are applied. Equal sort values use the ascending canonical typed row key (lexical, not natural numeric order); duplicate keys are rejected. Omitted rows mean partial/truncated with no overall totals. Without a limit, sort does not require complete input or unique row keys.",
                notes:
                  "These are the bounded computation grammar and representative unit conversions. Check actual column types, units, precision and completeness; the same unit dimension is required for conversion. Cross-currency conversion is not supported.",
              },
            }),
      };
      related.push({
        topic: "save_resource",
        item: "dashboard_schema_transform",
        detail: "schema",
      });
    } else if (item === "templates") {
      notes = [
        "The quickest way to a complete dashboard. Send save_resource(type=dashboard,action=create) with data {name, template: {id, sources}} instead of config, and one source for each listed slot. Sources are {type:site,siteId}, {type:sites,siteIds} or {type:team,teamId}.",
        "Preview with dryRun, then create with an idempotencyKey. The result is an ordinary dashboard: change it with cardEdits (see dashboard/editing). Card titles are English; cards without a title are named for their data in each reader's language.",
      ];
      facts = { templates: describeDashboardTemplates() };
      related.push({ topic: "dashboard", item: "card_presets" });
    } else if (item === "card_presets") {
      notes = [
        "Ready-made cards for common questions; prefer them to writing queries and bindings. Add one with cardEdits {action:add_preset, preset, answers} and optional title, cardId, size and position. search filters by ID, name, chart or category.",
        "answers holds a value for each listed answer. source is required; a choice or number with a default may be left out. Take events from query(type=events,view=types) and goals or funnels from discover; never invent them. detail=full lists the answers and their values.",
      ];
      const presets = describeCardPresets();
      facts = {
        cardPresets:
          depth === "brief"
            ? presets.map(({ answers, ...preset }) => ({
                ...preset,
                answers: answers.map(({ id }) => id),
              }))
            : presets,
        example: {
          action: "add_preset",
          preset: "top-pages",
          answers: { source: { type: "site", siteId: "<site id>" } },
          position: "start",
        },
      };
      related.push(
        { topic: "dashboard", item: "editing" },
        { topic: "dashboard", item: "templates" },
      );
    } else if (item === "layout") {
      notes = [
        "Every card must appear exactly once in layout.items. The base order and size determine deterministic first-fit placement; no manual coordinates or arbitrary sizes.",
        "Responsive overrides keyed by 2 or 4 may change order and sizes; missing overrides follow the base. New cards append in base order. Breakpoints use the container width.",
      ];
      facts = {
        baseColumns: BASE_LAYOUT_COLUMNS,
        columns: LAYOUT_COLUMN_COUNTS,
        sizes: CARD_SIZE_SPANS,
        breakpoints: DEFAULT_COLUMN_BREAKPOINTS,
        backfillRows: DEFAULT_BACKFILL_ROWS,
        limits: DASHBOARD_LIMITS,
        ...(depth === "schema"
          ? { schema: z.toJSONSchema(dashboardLayoutSchema, { io: "input" }) }
          : {}),
      };
    } else if (item === "definitions") {
      notes = [
        "Use actual fixed definitionId values, not ordinary query metric names. Check source-specific shapes. canvasDataRead lists the shapes that can be read as card data, canvasDataReadDimensions the categories. A category needs the same permission as its filter field: discover(type=dashboard_definition) lists those of this connection. Team visitor counts sum site-level distinct counts.",
        "Revenue, Attribution and Paths are site-only Canvas V2 definitions. Put report settings in domain, using the domain kind from each definition. Revenue and purchase attribution require one native currency or one conversion target. Attribution counts can be fractional and visitor rates have a separate denominator. Path identities preserve order and indicate omitted steps or grouped paths.",
      ];
      facts = {
        definitions: Object.values(DATA_DEFINITIONS).map((definition) =>
          describeCardDefinition(definition),
        ),
      };
    } else if (item === "examples") {
      notes = [
        "Replace <site id> with a discovered accessible site ID. The first example creates a dashboard from a template. canvasExample writes one fixed metric and a real Visit statistic by hand. Neither invents a goal or event. Execute creation only with a unique idempotencyKey.",
      ];
      facts = {
        example: dashboardTemplateExample,
        ...(depth === "brief"
          ? {}
          : { canvasExample: dashboardCanvasV2Example }),
      };
    } else if (item === "v1") {
      notes = [
        "Historical V1 input is converted to Canvas V2. Reads leave the stored row and revision unchanged. A saved change to cards or layout persists the conversion. Use dashboard/card_presets or dashboard/canvas_v2 for new cards.",
        "A V1 card has a visualization and slots. A slot selects definitionId, shape and semanticParams; each binding has an ID unique in the dashboard, a site, team or sites source, sourceParams such as goalId or funnelId, and context.filterMode. inherit combines the dashboard and binding filters; independent ignores the dashboard filter.",
        "Both the default read and configVersion=2 return Canvas datasets. See dashboard/data for query status, reference datasets and comparison windows.",
        "slot.type.definitionId=calculated combines operands A to F with + - * / and parentheses. Trend operands align by timestamp; a missing operand or a zero denominator gives null. The percent format displays a ratio, so do not multiply by 100. Calculations cannot be nested.",
        "geo-map reads country rows and heatmap reads 168 cells, day 0 being Monday, both for a single site and without comparison.",
      ];
      facts = {
        visualizations: Object.values(VISUALIZATIONS),
        ...(depth === "brief"
          ? {}
          : {
              calculated: {
                definitionId: CALCULATED_DEFINITION_ID,
                operands: OPERAND_KEYS,
                formats: CALCULATED_FORMATS,
                presets: FORMULA_PRESETS,
                maxLength: MAX_FORMULA_LENGTH,
                maxDepth: MAX_FORMULA_DEPTH,
                maxNodes: MAX_FORMULA_NODES,
              },
            }),
        ...(depth === "schema"
          ? {
              slot: z.toJSONSchema(slotSchema, { io: "input" }),
              calculatedParams: z.toJSONSchema(calculatedParamsSchema, {
                io: "input",
              }),
            }
          : {}),
      };
    } else if (item === "data") {
      notes = [
        "Use get_resource(type=dashboard,view=data,cardId=...,configVersion=2) for a saved card, without includeConfig, or previewCard in a dry run for a draft (see dashboard/editing). view=both also returns the card. For up to four saved cards, use view=data with cardIds and read data.cards in request order. The default range comes from the dashboard in UTC; the context of a query takes precedence.",
        "datasetEncoding=typed-dataset-refs-v1: look up each successful query's datasetId in datasets and referenceDatasetId in referenceDatasets. The arrays carry full typed rows and transform outputs; transformIssues reports errors by side. If the text content is a canvas_card_data_reference receipt, read structuredContent.data: the receipt alone has no analytics. Nothing here is a rendered image.",
        "Check each query's status and the source, precision and completeness of its datasets, including cursor on an incomplete Explore page. Report partial, unavailable and not_applicable as such rather than as zero; null can mean an empty denominator. Do not infer a total from a visible page, or reuse a result under another viewer or scope.",
        "Cards are read as on the dashboard page. A query with code capability-denied needs a field or resource this connection may not read; temporarily_unavailable (retryable) means that the database is briefly overloaded, so read the card again later. If a single card is too large for a response, each table keeps its first rows and metadata.rowsOmitted counts the rest.",
        "At most eight distinct underlying queries per card, comparison periods and each site of an explicit site set included; identical authorized requests share work. See limits for rows and ranges.",
        "Dashboard cards can run Canvas Visit, Event, Session and Visitor Explore over authorized sites. The caller's scopes govern filters and fields for both saved and draft cards. Use query_scoped_explore to discover capabilities for standalone queries.",
        "Several sites: counts are summed per site and visitors are not deduplicated across sites; ratios are recomputed from combined numerators and denominators. All sites must answer, or the query fails. Do not replace an explicit set of sites with the whole team.",
        "Geographic rows are country aggregates, not coordinates. The weekday and hour matrix sums activity, not clicks or scrolls; an hour without data is 0, which does not prove that collection was complete, and visitors cannot be added over hours. Category shares are of the returned rows unless the dataset says otherwise.",
      ];
      facts = {
        example: {
          subject: { type: "personal" },
          type: "dashboard",
          id: "<dashboard id>",
          view: "data",
          cardId: "<card id>",
          configVersion: DASHBOARD_CONFIG_VERSION_V2,
        },
        limits: CARD_DATA_LIMITS,
        relatedSkill: {
          topic: "skills",
          item: "dashboard_creation",
          detail: "full",
        },
      };
    } else if (item === "editing")
      notes = [
        "Read the dashboard without includeConfig for its card list; if you can edit it, defaults and layout are included. Read cardId for one complete card, and includeConfig=true only when you need everything. Use configVersion=2 to inspect Canvas config before updating. For data verification use view=data with cardId or up to four cardIds. Update with expectedVersion equal to the returned version; this is not configVersion.",
        "Send 1-50 cardEdits, applied in order and saved together or not at all. add_preset builds a card from dashboard/card_presets. upsert replaces a card or adds one you wrote; a new one needs size. New cards go to the end unless position is given. move takes position: start, end, {before: cardId} or {after: cardId}. resize takes size. remove also clears the layout of the card.",
        "move and resize change the 6-column base layout, or only the 2 or 4-column one with columns. The first move there gives those columns their own order, and cards added later go to its end; reset_layout with columns returns to following the base.",
        "Send defaults with any of range, filterDsl, scopePreference and comparison to change only those. defaults and cardEdits can be combined with each other and with name, description, icon or visibility, but not with config.",
        "Preview with dryRun and reread on conflict. Above 40 cards the preview shows only the places of the cards you edited. Do not overwrite a saved V2 card with V1.",
        "To see whether a card has data before saving it, add previewCard {cardId, timeRange} to data in the dry run. preview.cardData then holds that one card read from the draft, in the form dashboard/data describes; the time range defaults to that of the dashboard. Use previewCards {cardIds, timeRange} to read up to four cards into preview.cardResults. A validated config, a successful data query and a rendered browser chart are separate checks.",
        "For create, copy {subject,id,expectedVersion} copies a visible Dashboard in place of a template or config. For update, use copyCard with the same source fields plus cardId and a new asCardId; the card is inserted before cardEdits are applied.",
        "When copying, sources maps site:<id> or team:<id> to a replacement ID. If a moved binding needs a goal or funnel, the preview identifies the required resources keys. Map each key to its replacement ID and preview again.",
        "Update example data: {cardEdits:[{action:'move',cardId:'views',position:'start',columns:4}],defaults:{comparison:{mode:'off'}},previewCards:{cardIds:['views','sessions']}}. Use dryRun=true for this request and omit previewCards when saving.",
      ];
  }
  if (topic === "filter" && item) {
    notes = sharedNotes.filter;
    if (item === "syntax")
      facts = {
        version: FILTER_DSL_VERSION,
        maxLength: FILTER_DSL_MAX_LENGTH,
        syntax: FILTER_DSL_SYNTAX,
      };
    if (item === "operators")
      facts = {
        operators: FILTER_DSL_OPERATOR_IDS,
        help: { topic: "discover", detail: "schema" },
      };
    if (item === "examples")
      facts = {
        examples: FILTER_DSL_EXAMPLES,
        warning:
          "These are grammar examples; field access, event names and query scopes depend on the target. Validate before execution.",
      };
    if (item === "event_identity") {
      notes = [
        "Query events.types first. Its label is a display name; eventKey (custom:<name> or system:<name>) is the stable identity. Historical ordinary @/# names are not system facts. Do not merge equal display names.",
        "event.source records browser, server, internal or unknown provenance. Unknown is not proof of a browser or server source. Namespace alone does not establish provenance.",
        "OAuth grants expose event.key and event.source for Explore only. For Explore use query(mode=validate) with the actual source, grain, measures and filter; process_filter validates traffic queries and may reject an otherwise valid Explore filter. The API key field contract differs. Payload still requires both event_schema:read and analytics_detail:read for OAuth, including nested selectors.",
        "Explore eventTargets accepts observed tagged keys, bare ordinary names or explicit registered system objects. Name-only events.detail/events.fields/events.field_values are not system-identity target interfaces. Use Explore for identity-specific aggregation.",
      ];
      facts = {
        examples: [
          'event.key eq "system:@purchase"',
          'event.source eq "server"',
          'EVENT { $.key eq "custom:signup" } exists',
          'EVENT { $.key eq "system:@purchase" AND $.source eq "server" } exists',
        ],
      };
      related.push(
        { topic: "query", item: "explore", detail: "full" },
        { topic: "query", item: "events.types", detail: "full" },
      );
    }
    if (item === "scope")
      notes = [
        "Use auto unless a specific event/session/visitor scope is required. A filter may need a wider native entity scope; use process_filter explain and retain its effective scope.",
        "Do not silently expand to all observations of a matching visitor when the query requires matching observations only. Sequence relations require visitor/session scope or an explicit selector.",
      ];
  }
  if (topic === "mutations" && item)
    notes =
      (
        {
          "dry-run": [
            "dryRun defaults to true for create/update. Preview validates without writing business resources; it does not reserve a version or guarantee later execution. For goal/funnel/saved_filter/annotation, inspect preview.changes field/before/after and version for updates. Large values have bounded jsonPrefix/jsonLength and truncated=true; they are not complete configuration. validation=configuration_only means runtime data, uniqueness and later concurrent writes are not verified.",
          ],
          idempotency: [
            "Use a new key for each intended creation and the same key and unchanged payload for retries after uncertain outcomes. Do not use a new key merely because the first response was lost.",
          ],
          versioning: [
            "Use the latest expectedVersion for an update or delete. A conflict requires rereading and reconciling the changes. Tracking settings use a best-effort KV content hash, not atomic CAS.",
          ],
          references: [
            "For OAuth, get_resource(view=definition,includeReferences=true) on a goal or funnel reports visible dashboard bindings and formula operands. Deletion preview includes the same advisory scan automatically.",
            "The scan inspects up to four candidates in each of the personal and owning-team dashboard scopes through normal dashboard authorization, returning at most 24 matching bindings. complete=false always; no matches is not proof of no dependencies. Only visible dashboards are returned.",
            "Saved filters are stored as DSL in dashboard configs, not persistent saved-filter IDs. External clients may reference any resource ID. Review and update known references before deleting; no cascade, no lock, and no automatic blocking of confirmed deletion.",
          ],
          deletion: [
            "Preview the exact resource ID; confirm the effect and current version before deletion or archival. Verify absence afterwards. MCP does not delete sites or teams.",
          ],
        } as Record<string, string[]>
      )[item] ?? notes;
  return {
    summary: entry.summary,
    ...facts,
    notes: depth === "brief" ? notes.slice(0, 1) : notes,
    related,
  };
}

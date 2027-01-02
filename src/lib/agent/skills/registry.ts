import {
  type ChatSkillAdapter,
  chatSkillAdapters,
} from "@/lib/agent/skills/chat-adapters";
import {
  type McpSkillAdapter,
  mcpSkillAdapters,
} from "@/lib/agent/skills/mcp-adapters";

import legacy from "../../../../docs/skills.json";

interface SharedSkill {
  id: string;
  intent: string;
  scope: string;
  result: string;
  api?: (typeof legacy.taskRecipes)[number];
  mcp?: McpSkillAdapter;
}
const additional: SharedSkill[] = [
  {
    id: "exploratory_analysis",
    intent:
      "Investigate an open-ended analytics question with Explore, segment comparisons and evidence checks.",
    scope: "site",
    result:
      "Report a baseline, tested hypotheses, observations, uncertainty and actionable next steps.",
    mcp: {
      tools: ["discover", "get_help", "query", "query_batch", "process_filter"],
      queries: [
        "traffic.summary",
        "traffic.breakdown",
        "explore",
        "events.types",
        "events.fields",
      ],
      steps: [
        "Resolve the target, question, comparable range, reporting zone and metric denominator. Establish an aggregate baseline before drilling down.",
        "Discover query capabilities and applicable metrics/dimensions with queryType and source. Use standard queries for known aggregates; use Explore for explicit Visit or Event dimensions/measures.",
        "Select the likely contributors or surprising segments; inspect their intersection using a validated filter or Explore. Discover event identities and payload types instead of guessing.",
        "Read query/explore full and schema for source/grain constraints. Validate the intended query, execute directly, inspect result metadata and pagination; never use Explore in a batch.",
        "Check counterexamples, sample sizes, units, overlapping distinct counts and coverage. Use data_quality_diagnostics or conversion_analysis when relevant.",
        "Stop when the material question is answered or further queries cannot resolve uncertainty. Explain remaining limitations and do not claim causality.",
      ],
    },
  },
  {
    id: "filter_construction",
    intent:
      "Construct and validate complex DSL filters, selectors, aggregation and sequence conditions.",
    scope: "site",
    result:
      "Return a validated expression, effective scope and applicable query contract.",
    mcp: {
      tools: ["discover", "get_help", "query", "process_filter"],
      queries: [
        "filter_values",
        "events.types",
        "events.fields",
        "events.field_values",
        "explore",
      ],
      steps: [
        "Discover filter_field and actual candidate values; inspect observed event identities and typed fields when required.",
        "Read filter/syntax, operators, scope and examples. Build expressions with typed values; use explicit selectors for entity-level conditions.",
        "Use process_filter validate or explain for standard query filters and keep the effective scope. For Explore-specific fields or event identity use query(type=explore,mode=validate) with the actual source, grain and measures.",
        "Execute only when needed; report the selected observations, scope, unavailable fields and any permission limitations.",
      ],
    },
  },
  {
    id: "data_quality_diagnostics",
    intent:
      "Diagnose inconsistent analytics values, missing data, bounce rate, precision or aggregation differences.",
    scope: "site or team",
    result:
      "Report reproducible discrepancies, checked contracts, data coverage and unresolved uncertainty.",
    mcp: {
      tools: ["discover", "get_help", "query", "query_batch", "get_resource"],
      queries: [
        "traffic.summary",
        "traffic.timeseries",
        "traffic.breakdown",
        "explore",
        "goal.summary",
        "funnel",
      ],
      steps: [
        "Compare the exact target, half-open time range, reporting zone, filter, effective scope and resource definition. Check data source, precision and pagination metadata.",
        "Distinguish missing data, unsupported results, failed reads, undefined denominators and true zeros. Do not sum distinct counts across overlapping groups or average ratios without denominators.",
        "Compare like-for-like metrics on a bounded cohort; use Explore only if its source, grain and statistical semantics are equivalent. Do not treat rollup and raw data as automatically interchangeable.",
        "For event discrepancies distinguish standalone events from linked Visits. For goal/funnel discrepancies inspect definitions, progression scope and conversion windows.",
        "Report the evidence, possible explanations as hypotheses, and any limits of verification. Do not mutate tracking configuration or claim collection is broken without evidence.",
      ],
    },
  },
  {
    id: "traffic_investigation",
    intent: "Investigate a material traffic change without claiming causality.",
    scope: "site",
    result:
      "Report the change, baseline, likely contributing segments and limitations.",
    mcp: {
      tools: ["discover", "get_help", "query", "query_batch", "process_filter"],
      queries: [
        "traffic.summary",
        "traffic.timeseries",
        "traffic.breakdown",
        "traffic.channels",
        "traffic.pages",
        "traffic.referrers",
        "explore",
      ],
      steps: [
        "Establish site, period and comparable reference period. Query traffic.summary and traffic.timeseries to locate the change.",
        "Use compareTo with traffic.summary, then with traffic.channels, referrers, pages or a supported breakdown to find the rows behind the change. Go deeper only where they explain a material segment.",
        "Verify intersections with observed filter values or Explore; compare matched cohorts, not independently ranked segments. Read conversion_analysis if engagement or conversion is relevant.",
        "Check coverage and units; distinguish observed association from cause. Stop once material contributions and uncertainty are explained.",
      ],
    },
  },
  {
    id: "conversion_analysis",
    intent: "Investigate conversion goals and ordered funnels.",
    scope: "site",
    result: "Report conversion basis, rates, step drop-off and evidence.",
    mcp: {
      tools: ["discover", "get_resource", "query"],
      queries: [
        "events.types",
        "goal.summary",
        "goal.timeseries",
        "funnel",
        "attribution.report",
        "attribution.paths",
      ],
      steps: [
        "Discover actual events and existing goals/funnels. Do not invent an event name.",
        "Read definitions, goal basis and funnel window. Compare matching scopes and time ranges.",
        "Query summary, trend and funnel; report denominators and observed drop-off. Distinguish site-wide goal conversion from ordered funnel conversion; report absolute loss and largest relative drop-off separately.",
        "To find the sources of conversions, query attribution.report and attribution.paths. Like goal.summary, both accept an unsaved condition instead of a goal. Keep counting and lookback the same when comparing conversions.",
        "Use the same eligible cohort and conversion window when comparing periods. Do not infer that a traffic segment caused a conversion change without a matched analysis.",
      ],
    },
  },
  {
    id: "dashboard_creation",
    intent: "Create a useful responsive dashboard with valid data bindings.",
    scope: "team or personal",
    result:
      "Return the saved dashboard ID and verified configuration; distinguish configuration verification from data execution.",
    mcp: {
      tools: ["discover", "get_help", "get_resource", "save_resource", "query"],
      queries: ["events.types", "explore"],
      steps: [
        "Discover accessible data sources, existing goals/funnels and observed event names; select metrics that answer the requested question.",
        "Start from dashboard/templates and dashboard/card_presets: create with data.template, then add cards with add_preset. Only for a question no preset answers, read dashboard/canvas_v2, layout, definitions and examples, use allowed fixed definitions or a validated Explore query, address a real output field by datasetId and fieldId; respect the four allowed sizes.",
        "Arrange the base layout with move and resize edits and consider the 2 and 4-column layouts. Preview every write with dryRun, and check new cards with previewCard.",
        "Execute with a unique idempotencyKey, read includeConfig=true with configVersion=2 and compare the config. Read each selected card with get_resource(view=data,cardId,configVersion=2). Inspect actual query/transform status and dataset completeness; report unavailable/partial separately from verified data and browser rendering.",
      ],
    },
  },
  {
    id: "dashboard_optimization",
    intent:
      "Improve an existing dashboard without overwriting unrelated cards.",
    scope: "team or personal",
    result:
      "Report changed cards, current revision and verified layout/configuration.",
    mcp: {
      tools: ["get_resource", "save_resource", "get_help"],
      steps: [
        "Read the dashboard for its cards and layout, then each card to change with cardId and configVersion=2. Compare storedConfigVersion when supplied; read-only normalization does not persist migration.",
        "Consult dashboard/editing and layout; use cardEdits for targeted updates, add_preset for common new cards, and expectedVersion from the latest read. Do not overwrite stored V2 with a V1 card or use configVersion as the revision.",
        "Preview, execute, then read back. On conflict, reread and reconcile rather than blindly overwrite.",
      ],
    },
  },
  {
    id: "site_onboarding",
    intent: "Create and configure a site and guide actual SDK installation.",
    scope: "team",
    result:
      "Return the site identifier, installation instructions and observed tracking evidence.",
    mcp: {
      tools: [
        "discover",
        "create_site",
        "get_resource",
        "update_site_settings",
        "get_tracking_setup",
        "verify_tracking",
      ],
      steps: [
        "Find a permitted whole team and check the domain against existing sites.",
        "Preview creation and execute using an idempotency key. Read the current settings before any requested patch.",
        "Retrieve actual installation instructions. After installation, check verify_tracking; recent evidence is not proof of client installation.",
      ],
    },
  },
  {
    id: "tracking_diagnostics",
    intent: "Diagnose absent or unexpected tracking evidence.",
    scope: "site",
    result:
      "Report configuration status, recent evidence, and next checks without claiming unsupported causes.",
    mcp: {
      tools: ["get_resource", "get_tracking_setup", "verify_tracking"],
      steps: [
        "Check the authorized site's configuration and returned script information.",
        "Use verify_tracking to inspect recent evidence and config status. Review allowed domains, privacy and blocking rules.",
        "If client installation or network behavior is unknown, say so; no synthetic traffic.",
      ],
    },
  },
  {
    id: "resource_management",
    intent: "Safely create, update or remove analysis resources.",
    scope: "site, team or personal",
    result: "Report confirmed resource changes and read-back results.",
    mcp: {
      tools: ["discover", "get_resource", "save_resource", "delete_resource"],
      steps: [
        "Discover the resource and read current version. Consult resource-specific help and check dependent uses where possible.",
        "Preview requested creates or updates; use unique idempotency keys and expectedVersion. Reconcile conflicts.",
        "For deletion, confirm the exact ID, effect and version. Read back after execution.",
      ],
    },
  },
  {
    id: "system_diagnostics",
    intent: "Investigate scheduled task status and duration.",
    scope: "instance",
    result: "Report observed status, duration and limitations.",
    mcp: {
      tools: ["query_system", "get_system_detail"],
      steps: [
        "Query tasks for aggregate behavior, then task_runs for recent statuses.",
        "Read a relevant run by ID. Do not infer internal errors from status alone; logs are not exposed.",
      ],
    },
  },
  {
    id: "permission_diagnostics",
    intent: "Explain missing capability or permission.",
    scope: "integration",
    result: "Identify observed permission limitations and safe next steps.",
    mcp: {
      tools: ["get_context", "discover", "get_help"],
      steps: [
        "Read connection identity and current permissions; discover the intended target.",
        "Check required permissions in tool help and actual role/access. Do not probe hidden resources.",
        "Explain how the connection owner can edit authorization. Deliberately downscoped credentials may remain limited.",
      ],
    },
  },
];
export const agentSkills: readonly SharedSkill[] = [
  ...legacy.taskRecipes.map((api) => ({
    id: api.id,
    intent: api.intent,
    scope: api.scope,
    result: api.result,
    api,
    mcp: mcpSkillAdapters[api.id],
  })),
  ...additional,
];
const skillAliases: Readonly<Record<string, readonly string[]>> = {
  exploratory_analysis: [
    "explore",
    "ad hoc",
    "hypothesis",
    "drill down",
    "custom metric",
  ],
  filter_construction: ["dsl", "filter", "selector", "sequence", "scope"],
  data_quality_diagnostics: [
    "bounce",
    "rollup",
    "raw",
    "precision",
    "discrepancy",
    "missing data",
  ],
  traffic_investigation: ["bounce", "anomaly", "traffic change", "acquisition"],
  conversion_analysis: ["conversion", "drop-off"],
  event_analysis: ["explore", "payload", "custom event"],
  performance_analysis: [
    "web vitals",
    "core web vitals",
    "lcp",
    "fcp",
    "cls",
    "inp",
    "ttfb",
    "page speed",
    "性能",
    "网页性能",
  ],
  system_diagnostics: [
    "scheduled task",
    "cron",
    "task run",
    "failure",
    "定时任务",
  ],
};
const relatedSkills: Readonly<Record<string, readonly string[]>> = {
  exploratory_analysis: [
    "filter_construction",
    "data_quality_diagnostics",
    "traffic_investigation",
    "conversion_analysis",
  ],
  filter_construction: ["exploratory_analysis", "event_schema_exploration"],
  data_quality_diagnostics: ["exploratory_analysis", "tracking_diagnostics"],
  traffic_investigation: [
    "exploratory_analysis",
    "conversion_analysis",
    "data_quality_diagnostics",
  ],
  conversion_analysis: ["data_quality_diagnostics", "filter_construction"],
  event_analysis: [
    "exploratory_analysis",
    "event_schema_exploration",
    "filter_construction",
  ],
};

const normalizeSearchText = (value: string) =>
  value.toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * Matches a search against text values. The whole search may appear in one
 * value; otherwise every whitespace-separated term must appear in some value,
 * so multi-word searches such as "web vitals lcp" do not require one phrase.
 */
export function textMatchesSearch(
  values: readonly string[],
  search: string,
): boolean {
  const needle = normalizeSearchText(search);
  if (!needle) return true;
  const haystack = values.map(normalizeSearchText);
  if (haystack.some((value) => value.includes(needle))) return true;
  const terms = needle.split(" ");
  return (
    terms.length > 1 &&
    terms.every((term) => haystack.some((value) => value.includes(term)))
  );
}

export function skillMatchesSearch(id: string, search: string) {
  const skill = agentSkills.find((entry) => entry.id === id);
  if (!skill) return false;
  return textMatchesSearch(
    [
      skill.id,
      skill.intent,
      ...(skillAliases[id] ?? []),
      ...(skill.mcp?.tools ?? []),
      ...(skill.mcp?.queries ?? []),
    ],
    search,
  );
}

/** What the built-in assistant can do of the shared tasks. */
export function chatSkills(): readonly {
  id: string;
  intent: string;
  result: string;
  aliases: readonly string[];
  related: readonly string[];
  chat: ChatSkillAdapter;
}[] {
  return agentSkills.flatMap(({ id, intent, result }) => {
    const chat = Object.hasOwn(chatSkillAdapters, id)
      ? chatSkillAdapters[id]
      : undefined;
    return chat
      ? [
          {
            id,
            intent,
            result,
            aliases: skillAliases[id] ?? [],
            related: (relatedSkills[id] ?? []).filter((other) =>
              Object.hasOwn(chatSkillAdapters, other),
            ),
            chat,
          },
        ]
      : [];
  });
}

export function skillDirectory(transport?: "mcp") {
  return agentSkills.map(({ id, intent, scope, api, mcp }) => ({
    id,
    intent: transport === "mcp" ? (mcp?.intent ?? intent) : intent,
    scope,
    interfaces: { api: !!api, mcp: !!mcp },
    ...(mcp ? { tools: mcp.tools } : {}),
  }));
}
export function readAgentSkill(id: string, transport: "api" | "mcp") {
  const skill = agentSkills.find((s) => s.id === id);
  if (!skill) return undefined;
  const { intent, scope, result, api, mcp } = skill;
  if (transport === "api") {
    if (!api) return undefined;
    return {
      id,
      intent,
      scope,
      result,
      api,
      guidance: {
        operationIndex: "/.well-known/api-operations.json",
        operationSchema: "/.well-known/api-operations/{operationId}.json",
        fallback: "/.well-known/openapi.json",
        authentication:
          "Use securely configured API credentials; do not expose them.",
      },
    };
  }
  return {
    id,
    intent: mcp?.intent ?? intent,
    scope,
    result,
    interfaces: { api: !!api, mcp: !!mcp },
    mcp,
    ...(mcp
      ? {
          related: [
            ...mcp.tools.map((topic) => ({ topic })),
            ...(mcp.queries ?? []).map((item) => ({ topic: "query", item })),
            ...(relatedSkills[id] ?? []).map((item) => ({
              topic: "skills",
              item,
            })),
          ],
        }
      : {
          limitations: [
            "This task has no MCP adapter. Do not infer support from the API manifest.",
          ],
        }),
  };
}

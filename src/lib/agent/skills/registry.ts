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
    id: "traffic_investigation",
    intent: "Investigate a material traffic change without claiming causality.",
    scope: "site",
    result:
      "Report the change, baseline, likely contributing segments and limitations.",
    mcp: {
      tools: ["discover", "query", "query_batch"],
      queries: [
        "overview",
        "timeseries",
        "comparison",
        "comparison_breakdown",
        "breakdown",
      ],
      steps: [
        "Establish site, period and comparable reference period. Query overview and timeseries to locate the change.",
        "Use comparison and a supported comparison_breakdown. Inspect sources, pages or devices only when they explain a material segment.",
        "Check coverage and units; distinguish observed association from cause.",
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
      queries: ["event_types", "goal_summary", "goal_timeseries", "funnel"],
      steps: [
        "Discover actual events and existing goals/funnels. Do not invent an event name.",
        "Read definitions, goal basis and funnel window. Compare matching scopes and time ranges.",
        "Query summary, trend and funnel; report denominators and observed drop-off.",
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
      queries: ["event_types", "explore"],
      steps: [
        "Discover accessible data sources, existing goals/funnels and observed event names; select metrics that answer the requested question.",
        "Read dashboard/canvas_v2, layout, definitions and examples. Use allowed fixed definitions or a validated Explore query. Address a real output field by datasetId and fieldId; respect the four allowed sizes.",
        "Arrange the base layout and consider 2/4-column overrides. Validate the complete config with dryRun.",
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
        "Read includeConfig=true with configVersion=2 and identify the cards to change. Compare storedConfigVersion when supplied; read-only normalization does not persist migration.",
        "Consult dashboard/editing and layout; use cardEdits for targeted updates, size for new cards, and expectedVersion from the latest read. Do not overwrite stored V2 with a V1 card or use configVersion as the revision.",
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
export function skillDirectory() {
  return agentSkills.map(({ id, intent, scope, api, mcp }) => ({
    id,
    intent,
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
    intent,
    scope,
    result,
    interfaces: { api: !!api, mcp: !!mcp },
    mcp,
    ...(mcp
      ? {
          related: [
            ...mcp.tools.map((topic) => ({ topic })),
            ...(mcp.queries ?? []).map((item) => ({ topic: "query", item })),
          ],
        }
      : {
          limitations: [
            "This task has no MCP adapter. Do not infer support from the API manifest.",
          ],
        }),
  };
}

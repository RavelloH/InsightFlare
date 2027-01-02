import { z } from "zod";

import { domainHelp, helpTopics } from "@/lib/agent/help/domain-guides";
import { queryDetails } from "@/lib/agent/help/query-details";
import { queryGuides } from "@/lib/agent/help/query-guides";
import { toolDescriptions } from "@/lib/agent/help/tool-descriptions";
import { toolDetails } from "@/lib/agent/help/tool-details";
import { toolGuides } from "@/lib/agent/help/tool-guides";
import {
  readAgentSkill,
  skillDirectory,
  skillMatchesSearch,
  textMatchesSearch,
} from "@/lib/agent/skills/registry";
import { AgentValidationError } from "@/lib/agent/validation/issues";
import { updateCustomAnalysisSchema } from "@/lib/custom-dashboards/contract/custom-analysis";
import { mcpCreateCustomAnalysisSchema } from "@/lib/custom-dashboards/contract/custom-analysis-interfaces";
import { canvasWriteSchema } from "@/lib/custom-dashboards/server/write-schemas";
import {
  SCHEDULED_TASKS,
  type ScheduledTaskKey,
} from "@/lib/edge/scheduled-tasks/registry";

import { MCP_BATCH_POLICY, mcpQueryExecution } from "./batch-policy";
import {
  allowedQueryTypes,
  compareOptions,
  filterFields,
  options,
  paramsSchema,
  type QueryType,
  queryTypes,
  registry,
  schemas,
  type ScopePrincipal,
  type Tool,
  typeScopes,
  usesSavedGoal,
  visible,
} from "./contract";
import {
  dashboardWriteSchemaLinks,
  dashboardWriteSchemaModule,
  dashboardWriteSchemas,
  schemaLinks,
} from "./dashboard-resource";
import { describeExplore, exploreHelpParams } from "./explore-help";
import {
  type Extra,
  extra,
  goalWriteSchemas,
  requiredScopes,
  siteSettingsWriteSchemas,
  updateSiteSettingsHelpSchema,
} from "./operations";
import { renamedQuery } from "./query-registry";

const queryCommonHelp = {
  result_envelope: {
    summary: "Interpret and select query response data.",
    notes: [
      "Execute returns data and meta, including queryType, operation, subject, plannedScope, resolvedRange (except realtime), and provider metadata.",
      'Optional resultFields selects exact top-level data keys after execution and authorization. Pagination and meta are preserved. For example, with compareTo use ["change"], not ["data.change.views"]. Empty [] keeps metadata and pagination. Unknown keys fail at execution. Selection does not reduce provider work.',
      "Validate/explain do not read observed data or verify projected keys. For numerical results use execute.",
    ],
  },
  execution: {
    summary: "Validation, explanation and execution.",
    notes: [
      "Validate checks input, target, range and filter plan. Explain adds logical scope and source requirements; neither guarantees cost, resource data, precision or physical source.",
      "Execute returns observed data. Check meta and report the effective range, scope, data source, precision and pagination.",
    ],
  },
  batching: {
    summary: "Plan independent reads within the actual MCP budget.",
    budget: MCP_BATCH_POLICY,
    notes: [
      "Check per-query execution weights in discover(capability). Explore must use query directly.",
      "Sum weights before submitting independent queries. The shared clock is not a database snapshot. Retry only failed items and reduce result size or range if necessary.",
    ],
    related: [
      { topic: "query_batch", detail: "full" },
      { topic: "errors", detail: "full" },
    ],
  },
};

const ROOT_SEARCH_LIMIT = 5;

const systemTaskImpact = {
  background_upgrade: "Pending database upgrades stay unapplied.",
  visit_hourly_rollup:
    "Dashboard counters and trends for recent hours may lag behind raw visits.",
  event_hourly_rollup:
    "Event rollups and the event field catalog for recent hours may lag.",
  ai_requests_sync:
    "Cloudflare crawler request snapshots and historical backfill may lag.",
  site_insights: "Automatic insights are not updated.",
  notification_tick: "Notification rules are not evaluated or delivered.",
  database_maintenance:
    "Expired operational records accumulate and stale runs stay unmarked.",
  performance_report:
    "Only the optional anonymized diagnostics shared with InsightFlare are affected; site analytics are not.",
} satisfies Record<ScheduledTaskKey, string>;

function systemTaskHelp(detail: "brief" | "full" | "schema") {
  return {
    tasks: SCHEDULED_TASKS.map(({ key, name, description, schedule }) => ({
      key,
      name,
      schedule,
      ifFailing: systemTaskImpact[key],
      ...(detail === "brief" ? {} : { description }),
    })),
    failureDetails:
      "MCP exposes run status and duration. Run detail can also include a coarse reason category. An instance administrator can read a failed run's error name and message in the scheduled task run history of the InsightFlare admin console (app/manage/scheduled-tasks).",
  };
}

function searchableText(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value))
    for (const entry of value) searchableText(entry, out);
  else if (value && typeof value === "object")
    for (const [key, entry] of Object.entries(value))
      if (key !== "help") searchableText(entry, out);
  return out;
}

const everyCallScope = "analytics:read";
const furtherScopes = (scopes: readonly string[]) =>
  [...new Set(scopes.flatMap(requiredScopes))].filter(
    (scope) => scope !== everyCallScope,
  );
export function mcpAuthorizationHints() {
  return {
    method:
      "Ask the owner to edit this connection in InsightFlare authorization management. New business permissions take effect without reconnecting; a deliberately downscoped credential may remain restricted.",
    everyCall: [everyCallScope],
    furtherScopes: {
      note: "Needed besides everyCall. A query type that is not listed needs nothing more, unless it uses a saved filter or goal.",
      query: Object.fromEntries(
        queryTypes.options
          .map((type) => [type, furtherScopes(typeScopes(type))] as const)
          .filter(([, scopes]) => scopes.length > 0),
      ),
      savedFilterOrGoal: furtherScopes(["analysis:read"]),
      visitorOrSessionRecords: furtherScopes(["journey:read"]),
      resource: {
        "discover.project": furtherScopes(["site:read"]),
        "get_resource.site": furtherScopes(["site:read"]),
        "get_resource.site.data": furtherScopes([]),
        "get_resource.project": furtherScopes(["site:read"]),
        "get_resource.tracking_settings": furtherScopes(["tracking:read"]),
      },
      tool: Object.fromEntries(
        Object.entries(extra).map(([tool, entry]) => [
          tool,
          furtherScopes([entry.scope]),
        ]),
      ),
    },
  };
}
export function describeMcpTool(principal: ScopePrincipal, args: unknown) {
  const state = { search: undefined as string | undefined, searched: false };
  const result = describeHelp(principal, args, state);
  if (!state.search?.trim() || state.searched) return result;
  return {
    ...result,
    searchIgnored:
      "search only filters directories: the root directory, topic=skills, the query tool's query list, and dashboard card presets, definitions or the full Canvas V2 chart catalog. Drop item, or use get_help({ search }) to search everything.",
  };
}

function describeHelp(
  principal: ScopePrincipal,
  args: unknown,
  state: { search: string | undefined; searched: boolean },
) {
  const allowedTypes = allowedQueryTypes(principal);
  const {
    topic: requested,
    detail = "brief",
    item,
    search,
    limit,
    cursor,
  } = schemas.get_help.parse(args);
  state.search = search;
  const tools = Object.fromEntries(
    Object.entries(toolDescriptions).filter(([key]) =>
      visible(key as Tool, principal),
    ),
  );
  const topic = requested;
  const selectedItem = item;
  const tool =
    topic && Object.hasOwn(schemas, topic) ? (topic as Tool) : undefined;
  const topics = helpTopics.filter(
    (entry) => !entry.requires || visible(entry.requires, principal),
  );
  const q = search?.trim();
  function page<T extends { id: string }>(
    entries: readonly T[],
    {
      matcher = (entry, search) =>
        textMatchesSearch(searchableText(entry), search),
      maxPageSize = Infinity,
    }: {
      matcher?: (entry: T, search: string) => boolean;
      maxPageSize?: number;
    } = {},
  ) {
    if (q) state.searched = true;
    const matches = entries.filter((entry) => !q || matcher(entry, q));
    const index = cursor
      ? matches.findIndex((entry) => entry.id === cursor)
      : -1;
    if (cursor && index < 0) throw Error("invalid_cursor");
    const selected = matches.slice(
      index + 1,
      index + 1 + Math.min(limit ?? 20, maxPageSize),
    );
    const hasMore = index + 1 + selected.length < matches.length;
    return {
      items: selected,
      hasMore,
      cursor: hasMore ? selected.at(-1)?.id : null,
    };
  }
  const queryEntry = (id: QueryType) => ({
    id,
    summary: queryGuides[id].summary,
    help: {
      topic: "query",
      item: id,
      ...(detail === "schema" ? { detail: "schema" } : {}),
    },
  });
  const mcpSkills = () =>
    skillDirectory("mcp").filter((entry) => entry.interfaces.mcp);
  const rootSearchMatches = (search: string) => {
    const group = <T>(entries: T[], more: object) => ({
      items: entries.slice(0, ROOT_SEARCH_LIMIT),
      ...(entries.length > ROOT_SEARCH_LIMIT
        ? { hasMore: true, help: more }
        : {}),
    });
    const toolMatches = Object.entries(tools)
      .filter(([id, description]) =>
        textMatchesSearch([id, description], search),
      )
      .map(([id]) => ({ id, help: { topic: id } }));
    const skillMatches = mcpSkills()
      .filter((entry) => skillMatchesSearch(entry.id, search))
      .map(({ id, intent }) => ({
        id,
        intent,
        help: { topic: "skills", item: id },
      }));
    const queryMatches = (visible("query", principal) ? allowedTypes : [])
      .filter((id) => textMatchesSearch([id, queryGuides[id].summary], search))
      .map((id) => ({
        id,
        summary: queryGuides[id].summary,
        help: { topic: "query", item: id },
      }));
    return {
      ...(toolMatches.length ? { tools: toolMatches } : {}),
      ...(skillMatches.length
        ? { skills: group(skillMatches, { topic: "skills", search }) }
        : {}),
      ...(queryMatches.length
        ? { queries: group(queryMatches, { topic: "query", search }) }
        : {}),
    };
  };
  if (!topic) {
    if (item) throw Error("invalid_topic");
    return {
      tools: Object.keys(tools),
      topics: page(
        topics.map(({ id }) => ({ id })),
        {
          matcher: ({ id }, search) => {
            const entry = topics.find((topic) => topic.id === id);
            return textMatchesSearch(
              entry ? [entry.id, entry.summary, ...(entry.items ?? [])] : [id],
              search,
            );
          },
        },
      ),
      ...(q ? { matches: rootSearchMatches(q) } : {}),
      usage:
        "Select a tool or topic by its ID; item selects a query or subtopic. Use detail=full for operational guidance and detail=schema for exact contracts. Use topic=skills for workflows.",
    };
  }
  if (topic === "skills") {
    if (!selectedItem)
      return {
        skills: page(
          mcpSkills().map(({ tools: skillTools, ...entry }) => ({
            ...entry,
            ...(detail === "full"
              ? {
                  tools: skillTools,
                  availableTools:
                    skillTools?.filter((name) => visible(name, principal)) ??
                    [],
                }
              : {}),
            help: { topic: "skills", item: entry.id },
          })),
          { matcher: (entry, search) => skillMatchesSearch(entry.id, search) },
        ),
      };
    const skill = readAgentSkill(selectedItem, "mcp");
    if (!skill || !("interfaces" in skill)) throw Error("invalid_topic");
    const availableTools =
      skill.mcp?.tools.filter((name) => visible(name, principal)) ?? [];
    return {
      ...skill,
      availableTools,
      missingTools:
        skill.mcp?.tools.filter((name) => !visible(name, principal)) ?? [],
      availableQueries:
        skill.mcp?.queries?.filter((type) => allowedTypes.includes(type)) ?? [],
      scopeMeaning:
        "Availability is connection-level only; discover the effective permissions for each target.",
      ...(detail === "brief"
        ? {
            mcp: skill.mcp
              ? {
                  tools: skill.mcp.tools,
                  queries: skill.mcp.queries,
                  limitations: skill.mcp.limitations,
                }
              : undefined,
          }
        : {}),
    };
  }
  if (tool && !visible(tool, principal)) throw Error("denied");
  if (
    topic === "query" &&
    selectedItem &&
    Object.hasOwn(queryCommonHelp, selectedItem)
  ) {
    return queryCommonHelp[selectedItem as keyof typeof queryCommonHelp];
  }
  if (topic === "query" && selectedItem) {
    const views = allowedTypes.filter((id) =>
      id.startsWith(selectedItem + "."),
    );
    if (views.length && !queryTypes.safeParse(selectedItem).success)
      return {
        item,
        usage: "Choose one of these views, the first being the default.",
        views: views.map(queryEntry),
      };
    const parsed = queryTypes.safeParse(selectedItem);
    if (!parsed.success) {
      const suggestion = renamedQuery(selectedItem);
      if (!suggestion) throw Error("invalid_topic");
      throw new AgentValidationError(
        [{ path: ["item"], reason: "renamed_query", suggestion }],
        { topic: "query" },
      );
    }
    const key = parsed.data;
    const guide = queryGuides[key];
    const [type, view] = key.split(".");
    const subject =
      registry[key].subject === "team"
        ? { type: "team", id: "<team id>" }
        : { type: "site", id: "<site id>" };
    const example = {
      type,
      ...(view ? { view } : {}),
      subject,
      params: guide.params,
    };
    const compare =
      "compare" in guide
        ? {
            params: guide.compare,
            compareTo: { timeRange: { kind: "previous" } },
          }
        : undefined;
    return {
      item,
      operation: registry[key].operation,
      available: allowedTypes.includes(key),
      subject: registry[key].subject,
      requiredScopes: [...new Set(typeScopes(key).flatMap(requiredScopes))],
      ...(usesSavedGoal(key)
        ? { goalIdScopes: requiredScopes("analysis:read") }
        : {}),
      ...(detail === "schema"
        ? {
            params:
              key === "explore"
                ? exploreHelpParams(principal)
                : z.toJSONSchema(options[key], { io: "input" }),
            ...(compare && Object.hasOwn(compareOptions, key)
              ? {
                  paramsWithCompareTo: z.toJSONSchema(paramsSchema(key, true), {
                    io: "input",
                  }),
                }
              : {}),
          }
        : {}),
      scope: registry[key].scope,
      summary: guide.summary,
      execution: mcpQueryExecution(key),
      ...(key === "explore" && detail === "full"
        ? { capabilities: describeExplore(principal) }
        : {}),
      example: { ...example, mode: "validate" },
      ...(compare
        ? { compareExample: { ...example, ...compare, mode: "execute" } }
        : {}),
      ...(detail === "full"
        ? {
            notes: guide.notes,
            ...queryDetails[key],
            executeExample: { ...example, mode: "execute" },
            resultEnvelope:
              "Execute returns data and meta. Use resultFields to select top-level keys; pagination and meta are retained. Validate/explain do not execute.",
            related: [
              { topic: "query", item: "result_envelope" },
              { topic: "query", item: "execution" },
              { topic: "time_ranges" },
              { topic: "metrics" },
              { topic: "filter" },
            ],
          }
        : key === "traffic.sites"
          ? {
              notes: [
                "Trends are omitted unless interval is explicitly provided.",
              ],
            }
          : {}),
    };
  }
  if (topic === "save_resource" && selectedItem) {
    if (detail === "schema" && selectedItem.startsWith("dashboard_schema_")) {
      const schema = dashboardWriteSchemaModule(selectedItem);
      if (!schema) throw Error("invalid_topic");
      return {
        item,
        schema,
        schemaModules: schemaLinks(schema),
      };
    }
    const guide = domainHelp("resources", selectedItem, detail);
    if (!guide) throw Error("invalid_topic");
    if (selectedItem === "dashboard")
      return {
        item,
        ...guide,
        ...(detail === "schema"
          ? {
              dataSchemas: dashboardWriteSchemas(),
              schemaModules: dashboardWriteSchemaLinks(),
              schemaUsage:
                "Templates and add_preset build cards from predefined inputs. Resolve Canvas V2 $ref identifiers by fetching only the listed Help items you use; each lists its own references. Do not fetch the URNs over the network. V1 is still accepted as input but not described here; new saves return V2. Validation also applies stored-version, layout, role, authorization, and CAS checks.",
            }
          : {}),
      };
    if (selectedItem === "custom_analysis") {
      const dataSchemas =
        detail === "schema"
          ? {
              create: canvasWriteSchema(mcpCreateCustomAnalysisSchema),
              update: canvasWriteSchema(updateCustomAnalysisSchema),
            }
          : undefined;
      return {
        item,
        ...guide,
        ...(dataSchemas
          ? { dataSchemas, schemaModules: schemaLinks(dataSchemas) }
          : {}),
      };
    }
    if (
      !["goal", "funnel", "saved_filter", "annotation"].includes(selectedItem)
    )
      throw Error("invalid_topic");
    const resourceSchemas =
      detail === "schema"
        ? (() => {
            const { create, update, ...other } = goalWriteSchemas();
            return { goal: { create, update }, ...other };
          })()
        : undefined;
    return {
      item,
      ...guide,
      ...(detail === "schema"
        ? {
            dataSchemas:
              resourceSchemas?.[
                selectedItem as keyof NonNullable<typeof resourceSchemas>
              ],
          }
        : {}),
    };
  }
  if (!tool) {
    const entry = topics.find((entry) => entry.id === topic);
    if (!entry) throw Error("invalid_topic");
    const guide = domainHelp(topic, item, detail);
    if (!guide) throw Error("invalid_topic");
    if (topic === "dashboard") {
      const entries = guide as typeof guide & {
        cardPresets?: readonly { id: string }[];
        definitions?: readonly { id: string }[];
        presets?: readonly { id: string }[];
      };
      if (item === "canvas_v2" && entries.presets) {
        const { presets, ...rest } = entries;
        return { ...rest, presets: page(presets, { maxPageSize: 20 }) };
      }
      if (entries.cardPresets) {
        const { cardPresets, ...rest } = entries;
        return { ...rest, cardPresets: page(cardPresets) };
      }
      if (entries.definitions) {
        const { definitions, ...rest } = entries;
        return { ...rest, definitions: page(definitions) };
      }
    }
    if (topic === "system") return { ...guide, ...systemTaskHelp(detail) };
    return guide;
  }
  if (selectedItem) throw Error("invalid_topic");
  return {
    description: toolDescriptions[tool],
    ...(detail === "full"
      ? {
          ...toolGuides[tool],
          ...toolDetails[tool],
          ...(tool === "query_batch" ? { budget: MCP_BATCH_POLICY } : {}),
          prerequisites:
            Object.hasOwn(extra, tool) && tool !== "get_resource"
              ? requiredScopes(extra[tool as Extra].scope)
              : ["analytics:read"],
          ...(tool === "get_resource"
            ? {
                conditionalPrerequisites: {
                  definitions: requiredScopes("analysis:read"),
                  site: requiredScopes("site:read"),
                  project: requiredScopes("site:read"),
                  tracking_settings: requiredScopes("tracking:read"),
                },
              }
            : tool === "query"
              ? {
                  conditionalPrerequisites: {
                    saved_filter: requiredScopes("analysis:read"),
                    saved_goal: requiredScopes("analysis:read"),
                    "events.fields": requiredScopes("event_schema:read"),
                    "events.field_values": [
                      ...requiredScopes("event_schema:read"),
                      "analytics_detail:read",
                    ],
                  },
                }
              : tool === "search_records" || tool === "get_record"
                ? {
                    conditionalPrerequisites: {
                      journey: requiredScopes("journey:read"),
                    },
                  }
                : {}),
          recovery:
            "Use the returned error code and issues to correct input; for conflicts read the latest version, and for unavailable resources verify access rather than guessing IDs.",
        }
      : {}),
    related: topics
      .filter((entry) => entry.tools.includes(tool))
      .map(({ id }) => ({ topic: id })),
    ...(tool === "query" || tool === "process_filter"
      ? {
          fields: filterFields(principal),
          savedFilters: principal.scopes.includes("analysis:read"),
        }
      : {}),
    ...(tool === "query"
      ? {
          ...(detail !== "schema"
            ? {
                guides: Object.keys(queryCommonHelp).map((item) => ({
                  item,
                  help: { topic: "query", item },
                })),
              }
            : {
                paramsUsage:
                  "This schema describes the shared query envelope. An ID is a type and, after a dot, its view. Follow a query's help link to obtain its exact params schema; continue the directory with the same detail and cursor.",
              }),
          queries: page(allowedTypes.map(queryEntry)),
        }
      : {}),
    ...(detail === "schema"
      ? {
          schema:
            tool === "update_site_settings"
              ? updateSiteSettingsHelpSchema()
              : z.toJSONSchema(schemas[tool], { io: "input" }),
          ...(tool === "save_resource"
            ? { dataSchemas: goalWriteSchemas() }
            : tool === "update_site_settings"
              ? { dataSchemas: siteSettingsWriteSchemas() }
              : {}),
        }
      : {}),
  };
}

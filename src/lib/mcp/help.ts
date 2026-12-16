import { z } from "zod";

import { domainHelp, helpTopics } from "@/lib/agent/help/domain-guides";
import { queryDetails } from "@/lib/agent/help/query-details";
import { queryGuides } from "@/lib/agent/help/query-guides";
import { toolDescriptions } from "@/lib/agent/help/tool-descriptions";
import { toolDetails } from "@/lib/agent/help/tool-details";
import { toolGuides } from "@/lib/agent/help/tool-guides";
import { readAgentSkill, skillDirectory } from "@/lib/agent/skills/registry";

import {
  allowedQueryTypes,
  filterFields,
  options,
  queryTypes,
  registry,
  schemas,
  type ScopePrincipal,
  type Tool,
  visible,
} from "./contract";
import { dashboardWriteSchemas } from "./dashboard-resource";
import {
  type Extra,
  extra,
  goalWriteSchemas,
  requiredScopes,
} from "./operations";

export function mcpAuthorizationHints() {
  return {
    method:
      "Ask the owner to edit this connection in InsightFlare authorization management. New business permissions take effect without reconnecting; a deliberately downscoped credential may remain restricted.",
    queryScopes: Object.fromEntries(
      queryTypes.options.map((t) => [
        t,
        [
          ...new Set([
            ...requiredScopes(registry[t].scope),
            ...(t === "event_field_values" ? ["analytics_detail:read"] : []),
          ]),
        ],
      ]),
    ),
    journeyScopes: requiredScopes("journey:read"),
    resourceScopes: {
      "get_resource.site.includeConfig": requiredScopes("site:read"),
      "get_resource.tracking_settings": requiredScopes("tracking:read"),
      create_site: requiredScopes("site:write"),
      update_site: requiredScopes("site:write"),
      update_site_settings: requiredScopes("tracking:write"),
    },
    scopesByTool: Object.fromEntries(
      Object.entries(extra).map(([tool, entry]) => [
        tool,
        requiredScopes(entry.scope),
      ]),
    ),
  };
}
export function describeMcpTool(principal: ScopePrincipal, args: unknown) {
  const allowedTypes = allowedQueryTypes(principal);
  const {
    topic: requested,
    detail = "brief",
    item,
    search,
    limit,
    cursor,
  } = schemas.get_help.parse(args);
  const tools = Object.fromEntries(
    Object.entries(toolDescriptions).filter(([key]) =>
      visible(key as Tool, principal),
    ),
  );
  const topic = requested === "tools" && item ? item : requested;
  const selectedItem = requested === "tools" ? undefined : item;
  const tool =
    topic && Object.hasOwn(schemas, topic) ? (topic as Tool) : undefined;
  const topics = helpTopics.filter(
    (entry) => !entry.requires || visible(entry.requires, principal),
  );
  function page<T extends { id: string }>(entries: readonly T[]) {
    const q = search?.trim().toLowerCase();
    const matches = entries.filter(
      (entry) => !q || JSON.stringify(entry).toLowerCase().includes(q),
    );
    const index = cursor
      ? matches.findIndex((entry) => entry.id === cursor)
      : -1;
    if (cursor && index < 0) throw Error("invalid_cursor");
    const selected = matches.slice(index + 1, index + 1 + (limit ?? 20));
    const hasMore = index + 1 + selected.length < matches.length;
    return {
      items: selected,
      hasMore,
      cursor: hasMore ? selected.at(-1)?.id : null,
    };
  }
  if (topic === "index") {
    if (item) throw Error("invalid_topic");
    return {
      tools: Object.keys(tools),
      topics: page(topics.map(({ id }) => ({ id }))),
      usage:
        "Call get_help with topic=<tool or topic>, detail=full for guidance; item selects a query or subtopic; detail=schema gives exact contracts. Use topic=skills for workflows. Use get_help() for the legacy detailed directory.",
    };
  }
  if (!topic || topic === "tools") {
    if (item && !topic) throw Error("invalid_topic");
    return {
      tools,
      topics: page(
        topics.map(({ id, summary, items }) => ({
          id,
          summary,
          ...(items ? { items } : {}),
        })),
      ),
      usage:
        "Use topic and item from the directory. brief summarizes, full explains, schema returns exact contracts. Use search for directory entries.",
    };
  }
  if (topic === "skills") {
    if (!selectedItem)
      return {
        skills: page(
          skillDirectory().map((entry) => ({
            ...entry,
            availableTools:
              entry.tools?.filter((name) => visible(name, principal)) ?? [],
            help: { topic: "skills", item: entry.id },
          })),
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
              ? { tools: skill.mcp.tools, queries: skill.mcp.queries }
              : undefined,
          }
        : {}),
    };
  }
  if (tool && !visible(tool, principal)) throw Error("denied");
  if (topic === "query" && selectedItem) {
    const parsed = queryTypes.safeParse(selectedItem);
    if (!parsed.success) throw Error("invalid_topic");
    const key = parsed.data;
    const guide = queryGuides[key];
    return {
      item,
      operation: registry[key].operation,
      available: allowedTypes.includes(key),
      subject: registry[key].subject,
      requiredScopes: [
        ...new Set([
          ...requiredScopes(registry[key].scope),
          ...(key === "event_field_values" ? ["analytics_detail:read"] : []),
        ]),
      ],
      // Preserve the existing query-item schema for clients omitting detail.
      params: z.toJSONSchema(options[key], { io: "input" }),
      scope: registry[key].scope,
      summary: guide.summary,
      example: {
        type: key,
        subject:
          registry[key].subject === "team"
            ? { type: "team", id: "<team id>" }
            : { type: "site", id: "<site id>" },
        params: guide.params,
        mode: "validate",
      },
      ...(detail === "full"
        ? {
            notes: guide.notes,
            ...queryDetails[key],
            executeExample: {
              type: key,
              subject:
                registry[key].subject === "team"
                  ? { type: "team", id: "<team id>" }
                  : { type: "site", id: "<site id>" },
              params: guide.params,
              mode: "execute",
            },
            resultEnvelope:
              "Execute returns data and meta (queryType, operation, subject, plannedScope, resolvedRange except realtime, provider metadata). Optional resultFields selects exact top-level data keys after execution; pagination and meta are preserved. For example select current/reference/change without trend in comparison. Empty [] keeps metadata and pagination. Validate/explain do not return observed data or verify projected keys. For numerical results use mode=execute.",
            related: [
              { topic: "time_ranges" },
              { topic: "metrics" },
              { topic: "filter" },
            ],
          }
        : key === "team_sites"
          ? {
              notes: [
                "Trends are omitted unless interval is explicitly provided.",
              ],
            }
          : {}),
    };
  }
  if (topic === "save_resource" && selectedItem) {
    const guide = domainHelp("resources", selectedItem, detail);
    if (!guide) throw Error("invalid_topic");
    if (selectedItem === "dashboard")
      return {
        item,
        ...guide,
        ...(detail === "schema" || !schemas.get_help.parse(args).detail
          ? { dataSchemas: dashboardWriteSchemas() }
          : {}),
      };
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
    if (
      topic === "dashboard" &&
      (search !== undefined || limit !== undefined || cursor !== undefined)
    ) {
      const entries = guide as typeof guide & {
        definitions?: readonly { id: string }[];
        visualizations?: readonly { type: string }[];
      };
      if (entries.definitions) {
        const { definitions, ...rest } = entries;
        return { ...rest, definitions: page(definitions) };
      }
      if (entries.visualizations) {
        const { visualizations, ...rest } = entries;
        return {
          ...rest,
          visualizations: page(
            visualizations.map((entry) => ({ ...entry, id: entry.type })),
          ),
        };
      }
    }
    return guide;
  }
  if (selectedItem) throw Error("invalid_topic");
  return {
    description: toolDescriptions[tool],
    ...(detail === "full"
      ? {
          ...toolGuides[tool],
          ...toolDetails[tool],
          prerequisites:
            Object.hasOwn(extra, tool) && tool !== "get_resource"
              ? requiredScopes(extra[tool as Extra].scope)
              : ["analytics:read"],
          ...(tool === "get_resource"
            ? {
                conditionalPrerequisites: {
                  definitions: requiredScopes("analysis:read"),
                  "site.includeConfig": requiredScopes("site:read"),
                  tracking_settings: requiredScopes("tracking:read"),
                },
              }
            : tool === "query"
              ? {
                  conditionalPrerequisites: {
                    saved_filter: requiredScopes("analysis:read"),
                    event_fields: requiredScopes("event_schema:read"),
                    event_field_values: [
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
    ...(tool === "query" && detail !== "schema"
      ? {
          queries: page(
            allowedTypes.map((id) => ({
              id,
              summary: queryGuides[id].summary,
              help: { topic: "query", item: id },
            })),
          ),
        }
      : {}),
    ...(detail === "schema"
      ? {
          schema: z.toJSONSchema(schemas[tool], { io: "input" }),
          ...(tool === "save_resource"
            ? { dataSchemas: goalWriteSchemas() }
            : {}),
          ...(tool === "query"
            ? {
                params: Object.fromEntries(
                  Object.entries(options)
                    .filter(([key]) => allowedTypes.some((t) => t === key))
                    .map(([key, value]) => [
                      key,
                      z.toJSONSchema(value, { io: "input" }),
                    ]),
                ),
              }
            : {}),
        }
      : {}),
  };
}

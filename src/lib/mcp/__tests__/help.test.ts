// @vitest-environment node
import { STORED_EVENT_SOURCES } from "@insightflare/sdk-core/registry";
import { describe, expect, it } from "vitest";

import { helpTopics } from "@/lib/agent/help/domain-guides";
import { queryGuides } from "@/lib/agent/help/query-guides";
import { toolDescriptions } from "@/lib/agent/help/tool-descriptions";
import { mcpSkillAdapters } from "@/lib/agent/skills/mcp-adapters";
import {
  agentSkills,
  readAgentSkill,
  skillDirectory,
} from "@/lib/agent/skills/registry";
import { parseApiV1FilterDsl } from "@/lib/api-v1/analytics/overview";
import {
  CreateAnnotationBodySchema,
  CreateFunnelBodySchema,
  CreateGoalBodySchema,
  UpdateAnnotationBodySchema,
  UpdateFunnelBodySchema,
  UpdateGoalBodySchema,
} from "@/lib/api-v1/contract/resources";
import { parseFormula } from "@/lib/custom-dashboards/calc/formula";
import { DATA_DEFINITIONS } from "@/lib/custom-dashboards/contract/definitions";
import { CARD_SIZE_SPANS } from "@/lib/custom-dashboards/contract/sizes";
import { VISUALIZATIONS } from "@/lib/custom-dashboards/contract/visualizations";
import { dimensionsFor } from "@/lib/custom-dashboards/query/category";
import { supportsCanvasFixedCardData } from "@/lib/custom-dashboards/server/card-data-capabilities";
import {
  buildTemplate,
  templateInput,
} from "@/lib/custom-dashboards/server/resource-presets";
import { assertAnalyticsFilterAccess } from "@/lib/edge/analytics/contract/filter-access";
import { normalizeExploreEventTarget } from "@/lib/edge/analytics/contract/operations/explore";
import { SCHEDULED_TASKS } from "@/lib/edge/scheduled-tasks/registry";
import { FILTER_DSL_SYNTAX } from "@/lib/filter-contract/filter-dsl";
import { advertisedInput } from "@/lib/mcp/advertised-input";
import {
  describeMcpDiscovery,
  describeMcpTool,
  schemas,
  validateQueryHelpParams,
  visible,
} from "@/lib/mcp/analytics";
import { MCP_BATCH_POLICY, mcpQueryExecution } from "@/lib/mcp/batch-policy";
import { isComparable, queryTypes } from "@/lib/mcp/query-registry";
import {
  createSavedFilterSchema,
  updateSavedFilterSchema,
} from "@/lib/mcp/saved-filter-resource";

const principal = {
  kind: "oauth" as const,
  scopes: [
    "analytics:read",
    "analysis:read",
    "analysis:write",
    "event_schema:read",
    "analytics_detail:read",
    "journey:read",
    "site:read",
    "site:write",
    "tracking:read",
    "tracking:write",
    "system:read",
  ],
};
const basic = { kind: "oauth" as const, scopes: ["analytics:read"] };

it("requires an authorized site context and analytics scope for the system Registry catalog", () => {
  const input = {
    subject: { type: "site", id: "site" },
    search: "system:#print",
  };
  expect(() => describeMcpDiscovery("system_event", basic)).toThrow(
    "invalid_input",
  );
  expect(() =>
    describeMcpDiscovery("system_event", { ...basic, scopes: [] }, input),
  ).toThrow("denied");
  expect(describeMcpDiscovery("system_event", basic, input)).toMatchObject({
    items: [
      {
        eventKey: "system:#print",
        target: { system: true, name: "#print" },
        siteAvailability: "unknown",
        observation: "not_checked",
      },
    ],
    hasMore: false,
  });
});
function help(
  args: object,
  p: Parameters<typeof describeMcpTool>[0] = principal,
) {
  return describeMcpTool(p, args) as Record<string, any>;
}
function schemaKeys(schema: {
  properties?: Record<string, unknown>;
  anyOf?: unknown[];
  oneOf?: unknown[];
}): string[] {
  return [
    ...new Set([
      ...Object.keys(schema.properties ?? {}),
      ...[...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].flatMap((entry) =>
        schemaKeys(entry as typeof schema),
      ),
    ]),
  ].sort();
}
describe("agent help contracts", () => {
  it("covers every tool and validates its full-help example", () => {
    expect(help({ topic: "query", detail: "full" }).description).toBe(
      toolDescriptions.query,
    );
    expect(Object.keys(toolDescriptions).sort()).toEqual(
      Object.keys(schemas).sort(),
    );
    for (const topic of Object.keys(schemas) as (keyof typeof schemas)[]) {
      const h = help({ topic, detail: "full" });
      expect(h.description, topic).toBe(toolDescriptions[topic]);
      expect(h.notes.length, topic).toBeGreaterThan(0);
      expect(h.useCases.length, topic).toBeGreaterThan(0);
      expect(h.result, topic).toBeTruthy();
      expect(h.limitations.length, topic).toBeGreaterThan(0);
      expect(h.prerequisites, topic).toContain("analytics:read");
      expect(schemas[topic].safeParse(h.example).success, topic).toBe(true);
      const schema = help({ topic, detail: "schema" }).schema;
      expect(schema, topic).toBeTruthy();
      expect(Object.keys(h.parameters).sort(), topic).toEqual(
        schemaKeys(schema),
      );
    }
  });
  it("offers a compact permission-aware default directory", () => {
    for (const p of [basic, principal]) {
      const compact = help({}, p);
      expect([...compact.tools].sort()).toEqual(
        Object.keys(schemas)
          .filter((t) => visible(t as keyof typeof schemas, p))
          .sort(),
      );
      expect(() => help({ topic: "index" }, p)).toThrow("invalid_topic");
      const bytes = Buffer.byteLength(
        JSON.stringify({
          content: [{ type: "text", text: JSON.stringify(compact) }],
        }),
      );
      expect(bytes).toBeLessThan(3000);
      console.info(
        "Compact Help serialized bytes",
        compact.tools.length,
        bytes,
      );
    }
  });
  it("resolves all advertised full-help related links", () => {
    const failures: string[] = [];
    function check(value: unknown, source: string) {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        value.forEach((x) => check(x, source));
        return;
      }
      const record = value as Record<string, unknown>;
      if (
        typeof record.topic === "string" &&
        Object.keys(record).every((key) =>
          ["topic", "item", "detail"].includes(key),
        )
      ) {
        try {
          help(record);
        } catch {
          failures.push(source + " -> " + JSON.stringify(record));
        }
      }
      Object.values(record).forEach((x) => check(x, source));
    }
    for (const topic of Object.keys(schemas))
      check(help({ topic, detail: "full" }), topic);
    for (const topic of helpTopics)
      for (const item of topic.items ?? [undefined])
        check(
          help({ topic: topic.id, item, detail: "full" }),
          topic.id + "/" + item,
        );
    for (const item of schemas.query.shape.type.options)
      check(help({ topic: "query", item, detail: "full" }), "query/" + item);
    expect(failures).toEqual([]);
  });
  it("keeps full help topics readable within the transport budget", () => {
    for (const topic of helpTopics) {
      for (const item of topic.items ?? [undefined]) {
        const response = help({ topic: topic.id, item, detail: "full" });
        const bytes = Buffer.byteLength(
          JSON.stringify({
            content: [{ type: "text", text: JSON.stringify(response) }],
          }),
          "utf8",
        );
        expect(bytes, topic.id + "/" + (item ?? "")).toBeLessThan(60000);
      }
    }
  });
  it("keeps query schema discovery paginated and within the actual MCP transport budget", () => {
    for (const p of [
      basic,
      principal,
      { ...principal, kind: "apiKey" as const },
    ]) {
      const args = { topic: "query", detail: "schema", limit: 3 };
      const seen: string[] = [];
      function checkBudget(response: unknown, label: string) {
        const bytes = Buffer.byteLength(
          JSON.stringify({
            content: [{ type: "text", text: JSON.stringify(response) }],
          }),
          "utf8",
        );
        expect(bytes, label).toBeLessThan(60000);
      }
      const root = help({ topic: "query", detail: "schema", limit: 100 }, p);
      checkBudget(root, "all directory entries");
      expect(root.schema.properties).toHaveProperty("params");
      expect(root).not.toHaveProperty("params");
      let cursor: string | undefined;
      do {
        const response = help({ ...args, ...(cursor ? { cursor } : {}) }, p);
        checkBudget(response, "schema page");
        expect(response.queries.items.length).toBeLessThanOrEqual(3);
        for (const entry of response.queries.items) {
          expect(entry.help).toEqual({
            topic: "query",
            item: entry.id,
            detail: "schema",
          });
          expect(seen).not.toContain(entry.id);
          seen.push(entry.id);
          const item = help(entry.help, p);
          expect(item.params).toBeTruthy();
          checkBudget(item, entry.id);
        }
        cursor = response.queries.cursor ?? undefined;
      } while (cursor);
      expect(seen).toEqual(
        root.queries.items.map((entry: { id: string }) => entry.id),
      );
      expect(seen).toContain("explore");
      expect(seen.includes("events.field_values")).toBe(
        p.kind === "oauth" && p.scopes.includes("analytics_detail:read"),
      );
    }
  });
  it("covers every query with required parameter examples", () => {
    const types = queryTypes.options;
    expect(Object.keys(queryGuides).sort()).toEqual([...types].sort());
    for (const item of types) {
      const h = help({ topic: "query", item, detail: "full" });
      const schema = help({ topic: "query", item, detail: "schema" }).params;
      expect(h.params).toBeUndefined();
      expect(help({ topic: "query", item }).params).toBeUndefined();
      expect(h.summary, item).toBeTruthy();
      expect(h.notes.length, item).toBeGreaterThan(0);
      expect(Object.keys(h.parameters).sort(), item).toEqual(
        schemaKeys(schema),
      );
      expect(Object.keys(h.resultFields).length, item).toBeGreaterThan(0);
      expect(h.interpretation.length, item).toBeGreaterThan(0);
      expect(schemas.query.safeParse(h.executeExample).success, item).toBe(
        true,
      );
      expect(schemas.query.safeParse(h.example).success, item).toBe(true);
      expect(validateQueryHelpParams(item, h.example.params), item).toBe(true);
      // Required input fields must be present even before business validation.
      for (const key of schema.required ?? [])
        expect(h.example.params, item).toHaveProperty(key);
      if (!isComparable(item)) {
        expect(h.compareExample, item).toBeUndefined();
        expect(h.withCompareTo, item).toBeUndefined();
        continue;
      }
      expect(schemas.query.safeParse(h.compareExample).success, item).toBe(
        true,
      );
      expect(
        validateQueryHelpParams(item, h.compareExample.params, true),
        item,
      ).toBe(true);
      const { paramsWithCompareTo = schema } = help({
        topic: "query",
        item,
        detail: "schema",
      });
      const compared = schemaKeys(paramsWithCompareTo);
      const added = Object.keys(h.withCompareTo.parameters);
      expect(compared, item).toEqual(expect.arrayContaining(added));
      expect([...Object.keys(h.parameters), ...added], item).toEqual(
        expect.arrayContaining(compared),
      );
    }
  });
  it("rejects unsupported comparison breakdown metrics rather than silently losing them", () => {
    for (const metric of ["events", "bounceRate", "avgDurationMs"]) {
      const params = { dimension: "geo.country", metrics: [metric] };
      expect(validateQueryHelpParams("traffic.breakdown", params, true)).toBe(
        false,
      );
      expect(
        validateQueryHelpParams("traffic.summary", { metrics: [metric] }, true),
      ).toBe(true);
    }
    expect(
      validateQueryHelpParams(
        "traffic.breakdown",
        {
          dimension: "geo.country",
          metrics: ["views", "visitors", "sessions"],
        },
        true,
      ),
    ).toBe(true);
  });
  it("documents Explore examples, tagged identities and operation-specific filter access", () => {
    const full = help(
      { topic: "query", item: "explore", detail: "full" },
      basic,
    );
    const capability = full.capabilities;
    expect(capability.eventPayload).toBe(false);
    expect(capability.sources.event.eventSources).toEqual(STORED_EVENT_SOURCES);
    expect(
      capability.sources.event.targetExamples.map(normalizeExploreEventTarget),
    ).toEqual([
      "signup",
      { system: true, name: "@purchase" },
      { system: true, name: "@purchase" },
    ]);
    for (const params of Object.values(capability.examples))
      expect(validateQueryHelpParams("explore", params)).toBe(true);
    const identity = help(
      { topic: "filter", item: "event_identity", detail: "full" },
      basic,
    );
    expect(identity.examples.length).toBeGreaterThan(2);
    for (const expression of identity.examples) {
      const document = parseApiV1FilterDsl(expression);
      expect(() =>
        assertAnalyticsFilterAccess(document, basic, "explore"),
      ).not.toThrow();
      expect(() => assertAnalyticsFilterAccess(document, basic)).toThrow();
    }
    expect(
      help({ topic: "query", item: "explore", detail: "full" }, principal)
        .capabilities.eventPayload,
    ).toBe(true);
    const discovered = describeMcpDiscovery("capability", basic, {
      subject: { type: "site", id: "s" },
      queryType: "explore",
      limit: 100,
    }) as Record<string, any>;
    expect(
      discovered.items.find((item: { id: string }) => item.id === "explore")
        .capabilities,
    ).toEqual(capability);
    const skill = agentSkills.find((s) => s.id === "site_traffic_segmentation");
    expect(skill?.mcp?.queries).toContain("explore");
    expect(skill?.api?.operations).toContain("site.analytics.explore");
  });
  it("exposes separate resource schemas and avoids repeating dashboard schemas in explicit brief mode", () => {
    for (const item of [
      "goal",
      "funnel",
      "annotation",
      "saved_filter",
      "dashboard",
      "custom_analysis",
    ]) {
      expect(
        help({ topic: "save_resource", item, detail: "schema" }).dataSchemas
          .create,
      ).toBeTruthy();
      expect(
        help({ topic: "save_resource", item, detail: "full" }).notes.length,
      ).toBeGreaterThan(0);
    }
    expect(
      help({ topic: "save_resource", item: "dashboard", detail: "brief" })
        .dataSchemas,
    ).toBeUndefined();
    expect(
      help({ topic: "save_resource", item: "dashboard" }).dataSchemas,
    ).toBeUndefined();
  });
  it("validates resource-specific examples against actual business input schemas", () => {
    expect(
      help({ topic: "get_resource", detail: "full" }).limitations,
    ).toContain(
      "For Dashboard view=data, use cardId or up to four unique cardIds. For view=both, use cardId. Omit includeConfig for either data view.",
    );
    const schemasByType = {
      goal: [CreateGoalBodySchema, UpdateGoalBodySchema],
      funnel: [CreateFunnelBodySchema, UpdateFunnelBodySchema],
      annotation: [CreateAnnotationBodySchema, UpdateAnnotationBodySchema],
      saved_filter: [createSavedFilterSchema, updateSavedFilterSchema],
    };
    for (const [item, [create, update]] of Object.entries(schemasByType)) {
      const guide = help({ topic: "resources", item, detail: "full" });
      expect(
        schemas.save_resource.safeParse(guide.createExample).success,
        item,
      ).toBe(true);
      expect(create.safeParse(guide.createExample.data).success, item).toBe(
        true,
      );
      expect(update.safeParse(guide.updateExample.data).success, item).toBe(
        true,
      );
      expect(
        schemas.get_resource.safeParse(guide.readExample).success,
        item,
      ).toBe(true);
      expect(guide.deleteEffect, item).toBeTruthy();
    }
  });
  it("documents the executable subset using the same capability registry as card reads", () => {
    const definitions = help({
      topic: "dashboard",
      item: "definitions",
      detail: "full",
      limit: 100,
    }).definitions.items;
    for (const definition of Object.values(DATA_DEFINITIONS)) {
      const entry = definitions.find(
        (item: { id: string }) => item.id === definition.id,
      );
      for (const source of definition.sources) {
        expect(entry.canvasDataRead[source]).toEqual(
          definition.shapes.filter((shape) =>
            supportsCanvasFixedCardData(definition.id, shape, source, true),
          ),
        );
        if (definition.shapes.includes("category-series"))
          expect(entry.canvasDataReadDimensions[source]).toEqual(
            source === "site"
              ? dimensionsFor(definition.id, source)
              : source === "team" &&
                  entry.canvasDataRead.team.includes("category-series")
                ? ["site"]
                : [],
          );
      }
    }
  });
  it("supports focused dashboard documentation lookup", () => {
    const first = help({
      topic: "dashboard",
      item: "definitions",
      search: "traffic",
      limit: 2,
      detail: "full",
    }).definitions;
    expect(first.items).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    const next = help({
      topic: "dashboard",
      item: "definitions",
      search: "traffic",
      limit: 2,
      cursor: first.cursor,
      detail: "full",
    }).definitions;
    expect(next.items[0].id).not.toBe(first.items[0].id);
    expect(
      help({
        topic: "dashboard",
        item: "v1",
        detail: "schema",
      }).slot.properties,
    ).toHaveProperty("bindings");
    // Every guide the directory names can be read, at every depth.
    for (const { item } of help({ topic: "dashboard" }).items)
      for (const detail of ["brief", "full", "schema"])
        expect(
          help({ topic: "dashboard", item, detail }).notes.length,
          item,
        ).toBeGreaterThan(0);
    expect(
      schemas.get_resource.safeParse(
        help({ topic: "dashboard", item: "data", detail: "full" }).example,
      ).success,
    ).toBe(true);
  });
  it("derives dashboard layout and visualization facts from the real registries", () => {
    expect(
      help({ topic: "dashboard", item: "layout", detail: "full" }).sizes,
    ).toEqual(CARD_SIZE_SPANS);
    expect(help({ topic: "dashboard", item: "v1" }).visualizations).toEqual(
      Object.values(VISUALIZATIONS),
    );
  });
  it("preserves the restricted tool directory and supports search/pagination", () => {
    expect(help({}, basic).tools.sort()).toEqual(
      Object.keys(schemas)
        .filter((t) => visible(t as keyof typeof schemas, basic))
        .sort(),
    );
    expect(() =>
      help({ topic: "save_resource", detail: "schema" }, basic),
    ).toThrow("denied");
    expect(() => help({ topic: "dashboard", item: "layout" }, basic)).toThrow(
      "invalid_topic",
    );
    expect(
      help({ topic: "query", item: "events.fields" }, basic).available,
    ).toBe(false);
    const first = help({ limit: 2 }).topics;
    const next = help({ limit: 2, cursor: first.cursor }).topics;
    expect(first.items).toHaveLength(2);
    expect(next.items[0].id).not.toBe(first.items[0].id);
    expect(
      help({ search: "dashboard" }).topics.items.some(
        (t: { id: string }) => t.id === "dashboard",
      ),
    ).toBe(true);
    expect(() => help({ cursor: "not-a-topic" })).toThrow("invalid_cursor");
  });
  it("searches tools, skills and queries from the root directory", () => {
    const ids = (group?: { items: { id: string }[] }) =>
      group?.items.map((entry) => entry.id) ?? [];
    const performance = help({ search: "performance" });
    expect(ids(performance.matches.skills)).toContain("performance_analysis");
    expect(ids(performance.matches.queries)).toContain("performance.summary");
    expect(
      performance.matches.tools.map((entry: { id: string }) => entry.id),
    ).toContain("query_system");
    for (const search of ["web vitals", "Core Web Vitals", "性能"])
      expect(ids(help({ search }).matches.skills), search).toContain(
        "performance_analysis",
      );
    expect(
      ids(help({ search: "scheduled task failure" }).matches.skills),
    ).toContain("system_diagnostics");
    expect(help({ search: "no-such-help-entry" }).matches).toEqual({});
    expect(help({}).matches).toBeUndefined();
    expect(help({ search: "performance" }, basic).matches.tools ?? []).toEqual(
      expect.not.arrayContaining([
        expect.objectContaining({ id: "query_system" }),
      ]),
    );
  });
  it("searches every word of a multi-word query inside topic directories", () => {
    const skills = (search: string) =>
      help({ topic: "skills", search }).skills.items.map(
        (entry: { id: string }) => entry.id,
      );
    expect(skills("web vitals")).toContain("performance_analysis");
    expect(skills("LCP")).toContain("performance_analysis");
    expect(skills("cron")).toContain("system_diagnostics");
    expect(
      help({ topic: "query", search: "web vitals" }).queries.items.map(
        (entry: { id: string }) => entry.id,
      ),
    ).toContain("performance.summary");
  });
  it("says when search does not apply to the requested help", () => {
    expect(help({ topic: "system", search: "failure" }).searchIgnored).toEqual(
      expect.any(String),
    );
    expect(help({ topic: "skills", search: "bounce" }).searchIgnored).toBe(
      undefined,
    );
    expect(help({ topic: "system" }).searchIgnored).toBeUndefined();
  });
  it("lists only MCP-capable skills in the MCP skill directory", () => {
    const listed = help({ topic: "skills", limit: 100 }).skills.items.map(
      (entry: { id: string }) => entry.id,
    );
    expect(listed.sort()).toEqual(
      skillDirectory()
        .filter((entry) => entry.interfaces.mcp)
        .map((entry) => entry.id)
        .sort(),
    );
    expect(listed).toContain("revenue_analysis");
  });
  it("derives system help from the scheduled task registry", () => {
    const brief = help({ topic: "system" });
    expect(brief.tasks.map((task: { key: string }) => task.key)).toEqual(
      SCHEDULED_TASKS.map((task) => task.key),
    );
    for (const task of brief.tasks) {
      expect(task.ifFailing, task.key).toEqual(expect.any(String));
      expect(task.description, task.key).toBeUndefined();
    }
    expect(brief.failureDetails).toContain("error name and message");
    expect(
      help({ topic: "system", detail: "full" }).tasks.map(
        (task: { description: string }) => task.description,
      ),
    ).toEqual(SCHEDULED_TASKS.map((task) => task.description));
    expect(() => help({ topic: "system" }, basic)).toThrow("invalid_topic");
  });
});

describe("shared agent skills", () => {
  it("preserves every legacy recipe and maps only actual tools and queries", () => {
    const api = skillDirectory().filter((x) => x.interfaces.api);
    const addedSkills = ["scoped_visit_scalars", "custom_analysis_management"];
    expect(api.map(({ id }) => id)).toEqual(
      expect.arrayContaining(addedSkills),
    );
    expect(api.filter(({ id }) => !addedSkills.includes(id))).toHaveLength(29);
    expect(readAgentSkill("scoped_visit_scalars", "mcp")).toMatchObject({
      mcp: { tools: ["discover", "get_help", "query_scoped_explore"] },
    });
    expect(readAgentSkill("custom_analysis_management", "mcp")).toMatchObject({
      mcp: {
        tools: [
          "discover",
          "get_help",
          "get_resource",
          "save_resource",
          "delete_resource",
        ],
      },
    });
    expect(new Set(agentSkills.map((x) => x.id)).size).toBe(agentSkills.length);
    expect(
      Object.keys(mcpSkillAdapters).every((id) => api.some((s) => s.id === id)),
    ).toBe(true);
    for (const skill of agentSkills) {
      for (const tool of skill.mcp?.tools ?? [])
        expect(schemas[tool], skill.id).toBeTruthy();
      for (const query of skill.mcp?.queries ?? [])
        expect(queryTypes.options.includes(query), skill.id).toBe(true);
      if (skill.api) expect(readAgentSkill(skill.id, "api")).toBeTruthy();
    }
    expect(
      help({ topic: "skills", item: "revenue_analysis", detail: "full" })
        .interfaces.mcp,
    ).toBe(true);
    expect(readAgentSkill("dashboard_creation", "api")).toBeUndefined();
  });
  it("supports progressive reading and shows connection permission limitations", () => {
    expect(
      help({ topic: "skills", search: "dashboard_creation" }).skills.items,
    ).toHaveLength(1);
    const brief = help({ topic: "skills", item: "dashboard_creation" });
    const full = help(
      { topic: "skills", item: "dashboard_creation", detail: "full" },
      basic,
    );
    expect(brief.mcp.steps).toBeUndefined();
    expect(full.mcp.steps.length).toBeGreaterThan(2);
    expect(full.missingTools).toContain("save_resource");
    expect(full.availableTools).toContain("query");
    expect(
      help({ topic: "skills", search: "explore" }).skills.items.map(
        (x: { id: string }) => x.id,
      ),
    ).toEqual(
      expect.arrayContaining(["exploratory_analysis", "event_analysis"]),
    );
    expect(
      help({ topic: "skills", search: "DSL" }).skills.items.map(
        (x: { id: string }) => x.id,
      ),
    ).toContain("filter_construction");
    expect(
      help({ topic: "skills", search: "bounce" }).skills.items.map(
        (x: { id: string }) => x.id,
      ),
    ).toContain("data_quality_diagnostics");
    expect(() => help({ topic: "skills", item: "missing" })).toThrow(
      "invalid_topic",
    );
  });
  it("returns actual DSL, formula and valid dashboard configuration examples", () => {
    expect(
      help({ topic: "filter", item: "syntax", detail: "full" }).syntax,
    ).toEqual(FILTER_DSL_SYNTAX);
    const formula = help({
      topic: "dashboard",
      item: "v1",
      detail: "full",
    }).calculated;
    for (const example of Object.values(formula.presets))
      expect(parseFormula(String(example)).ok).toBe(true);
    const example = help({
      topic: "dashboard",
      item: "examples",
      detail: "full",
    }).example;
    expect(schemas.save_resource.safeParse(example).success).toBe(true);
    const config = buildTemplate(
      templateInput.parse(example.data.template),
      [],
    );
    expect(config.cards.length).toBeGreaterThan(0);
  });
});

describe("runtime capability discovery", () => {
  it("paginates and searches actual dashboard definitions and visualizations", () => {
    const first = describeMcpDiscovery("dashboard_definition", principal, {
      search: "traffic",
      limit: 2,
    }) as Record<string, any>;
    expect(first.items).toHaveLength(2);
    expect(
      first.items.every((item: { id: string }) =>
        item.id.startsWith("traffic."),
      ),
    ).toBe(true);
    const second = describeMcpDiscovery("dashboard_definition", principal, {
      search: "traffic",
      limit: 2,
      cursor: first.cursor,
    }) as Record<string, any>;
    expect(second.items[0].id).not.toBe(first.items[0].id);
    expect(
      (
        describeMcpDiscovery("visualization", principal, {
          search: "metric-list",
        }) as Record<string, any>
      ).items.some((item: { id: string }) => item.id === "metric-list"),
    ).toBe(true);
    expect(() => describeMcpDiscovery("dashboard_definition", basic)).toThrow(
      "denied",
    );
    expect(() =>
      describeMcpDiscovery("metric", principal, { cursor: "unknown" }),
    ).toThrow("invalid_cursor");
  });
  it("discovers only query-compatible metrics and dimensions for a target", () => {
    const catalog = (
      type: string,
      input: Parameters<typeof describeMcpDiscovery>[2] = {},
    ) =>
      describeMcpDiscovery(type, principal, { limit: 100, ...input }) as Record<
        string,
        any
      >;
    const ids = (
      type: string,
      input: Parameters<typeof describeMcpDiscovery>[2] = {},
    ) => catalog(type, input).items.map((entry: { id: string }) => entry.id);
    expect(ids("metric", { queryType: "traffic.breakdown" })).toEqual([
      "views",
      "sessions",
      "visitors",
    ]);
    expect(ids("metric", { queryType: "explore", source: "visit" })).toContain(
      "viewsPerSession",
    );
    expect(ids("metric", { queryType: "explore", source: "event" })).toEqual(
      [],
    );
    expect(
      catalog("metric", { queryType: "explore", source: "event" })
        .measureOperations,
    ).toContain("sum");
    expect(
      ids("dimension", { queryType: "explore", source: "visit" }),
    ).toContain("country");
    expect(
      ids("dimension", { queryType: "explore", source: "visit" }),
    ).not.toContain("geo.country");
    expect(
      ids("dimension", { queryType: "performance.breakdown" }).sort(),
    ).toEqual(["geo.country", "page.path"]);
    expect(ids("metric", { subject: { type: "team", id: "t" } })).not.toContain(
      "lcp",
    );
    expect(
      ids("metric", {
        subject: { type: "team", id: "t" },
        queryType: "performance.summary",
      }),
    ).toEqual([]);
    expect(ids("metric", { queryType: "goal.summary" })).toContain(
      "conversionRate",
    );
    for (const queryType of queryTypes.options) {
      // These queries return records rather than aggregate metrics.
      if (
        [
          "explore",
          "realtime.events",
          "realtime.sessions",
          "realtime.visitors",
        ].includes(queryType)
      )
        continue;
      expect(ids("metric", { queryType }), queryType).not.toEqual([]);
    }
    expect(
      catalog("metric", { queryType: "events.types" }).items.find(
        (entry: { id: string }) => entry.id === "views",
      ),
    ).toMatchObject({
      uses: [{ role: "result", meaning: "Event occurrences, not page views." }],
    });
    expect(catalog("metric", { queryType: "realtime" }).items[0]).toMatchObject(
      {
        id: "activeNow",
        additive: false,
      },
    );
    expect(
      catalog("metric", { queryType: "explore", source: "visit" }),
    ).toMatchObject({
      numericFields: ["durationMs"],
    });
    expect(
      catalog("metric", { queryType: "explore", source: "event" }),
    ).toMatchObject({
      countEntities: ["event", "visit", "session", "visitor"],
    });
    expect(
      catalog("dimension", {
        queryType: "explore",
        source: "visit",
      }).items.find((entry: { id: string }) => entry.id === "visitedAt"),
    ).toMatchObject({
      valueType: "integer",
      unit: "epoch-ms",
      nullable: false,
    });
    expect(
      catalog("dimension", {
        queryType: "explore",
        source: "event",
      }).items.find((entry: { id: string }) => entry.id === "country"),
    ).toMatchObject({ uses: [{ grains: ["event", "visit"], nullable: true }] });
    expect(catalog("dimension", { queryType: "filter_values" }).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "geo.country",
          uses: [
            expect.objectContaining({ role: "input", path: "params.field" }),
          ],
        }),
      ]),
    );
    expect(() => catalog("metric", { source: "visit" })).toThrow(
      "invalid_input",
    );
    expect(() => catalog("filter_field", { queryType: "explore" })).toThrow(
      "invalid_input",
    );
    expect(
      catalog("metric", { queryType: "traffic.summary" }).items.find(
        (x: { id: string }) => x.id === "bounceRate",
      ),
    ).toMatchObject({ unit: "ratio", additive: false });
    expect(
      catalog("dimension", {
        queryType: "explore",
        source: "event",
      }).items.find((x: { id: string }) => x.id === "key"),
    ).toMatchObject({
      uses: [
        {
          queryType: "explore",
          source: "event",
          fieldKind: "event",
          grains: ["event"],
          nullable: false,
          role: "input",
        },
      ],
    });
  });
  it("keeps capability listing compact and publishes real batch scheduling weights", () => {
    const listed = describeMcpDiscovery("capability", principal, {
      limit: 100,
    }) as Record<string, any>;
    expect(
      listed.items.find((item: { id: string }) => item.id === "explore"),
    ).not.toHaveProperty("capabilities");
    for (const type of queryTypes.options) {
      expect(
        listed.items.find((item: { id: string }) => item.id === type).execution,
      ).toEqual(mcpQueryExecution(type));
      expect(help({ topic: "query", item: type }).execution).toEqual(
        mcpQueryExecution(type),
      );
    }
    expect(help({ topic: "query_batch", detail: "full" }).budget).toEqual(
      MCP_BATCH_POLICY,
    );
    expect(
      help({ topic: "query", item: "batching", detail: "full" }).budget,
    ).toEqual(MCP_BATCH_POLICY);
  });
  it("returns only paged field and capability metadata", () => {
    const fields = describeMcpDiscovery("filter_field", basic, {
      search: "geo.country",
      limit: 1,
    }) as Record<string, any>;
    expect(fields.fields).toBeUndefined();
    expect(fields.items[0]).toMatchObject({
      id: "geo.country",
      valueKind: expect.any(String),
      operators: expect.any(Array),
    });
    const target = describeMcpDiscovery("capability", basic, {
      subject: { type: "site", id: "s" },
      limit: 100,
    }) as Record<string, any>;
    const ids = target.items.map((x: { id: string }) => x.id);
    expect(ids).not.toContain("traffic.sites");
    expect(ids).not.toContain("events.field_values");
    expect(target.queries).toBeUndefined();
    expect(target.effectiveQueries).toBeUndefined();
  });
});

it("advertises only effective linked-visit geography in Explore MCP schema", () => {
  const input = { topic: "query", item: "explore", detail: "schema" };
  const oauthSchema = JSON.stringify(help(input).params);
  expect(oauthSchema).not.toContain('"region"');
  expect(oauthSchema).not.toContain('"city"');
  expect(oauthSchema).toContain('"country"');
  const keySchema = JSON.stringify(
    help(input, { ...principal, kind: "apiKey" }).params,
  );
  expect(keySchema).toContain('"region"');
  expect(keySchema).toContain('"city"');
});
it("keeps API project deletion out of the MCP skill intent", () => {
  const id = "project_inventory_and_management";
  expect(help({ topic: "skills", item: id }).intent).not.toMatch(/delete/i);
  expect(
    skillDirectory("mcp").find((skill) => skill.id === id)?.intent,
  ).not.toMatch(/delete/i);
  expect(readAgentSkill(id, "api")?.intent).toMatch(/delete/i);
});

it("returns complete detail=schema documentation for update_site_settings, query_system, and query_scoped_explore", () => {
  const settingsHelp = help({
    topic: "update_site_settings",
    detail: "schema",
  });
  expect(settingsHelp.schema).toMatchObject({
    oneOf: [
      {
        type: "object",
        properties: {
          subject: expect.any(Object),
          id: expect.any(Object),
          expectedVersion: expect.any(Object),
          dryRun: expect.objectContaining({ type: "boolean", default: true }),
          type: { type: "string", const: "tracking" },
          data: expect.objectContaining({
            type: "object",
            properties: expect.objectContaining({
              trackQuery: expect.any(Object),
            }),
            additionalProperties: false,
            minProperties: 1,
          }),
        },
        required: ["subject", "id", "expectedVersion", "type", "data"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          subject: expect.any(Object),
          id: expect.any(Object),
          expectedVersion: expect.any(Object),
          dryRun: expect.objectContaining({ type: "boolean", default: true }),
          type: { type: "string", const: "privacy" },
          data: expect.objectContaining({
            type: "object",
            properties: expect.objectContaining({
              euMode: expect.any(Object),
              respectDoNotTrack: expect.any(Object),
            }),
            additionalProperties: false,
            minProperties: 1,
          }),
        },
        required: ["subject", "id", "expectedVersion", "type", "data"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          subject: expect.any(Object),
          id: expect.any(Object),
          expectedVersion: expect.any(Object),
          dryRun: expect.objectContaining({ type: "boolean", default: true }),
          type: { type: "string", const: "blocking" },
          data: expect.objectContaining({
            type: "object",
            propertyNames: expect.objectContaining({
              type: "string",
              enum: expect.arrayContaining(["domains", "paths", "countries"]),
            }),
            additionalProperties: expect.objectContaining({
              type: "array",
              maxItems: 200,
              items: expect.objectContaining({
                type: "string",
                maxLength: 1024,
              }),
            }),
            minProperties: 1,
          }),
        },
        required: ["subject", "id", "expectedVersion", "type", "data"],
        additionalProperties: false,
      },
    ],
  });
  expect(settingsHelp.dataSchemas).toMatchObject({
    tracking: expect.objectContaining({
      type: "object",
      properties: expect.objectContaining({
        trackQuery: expect.any(Object),
      }),
      additionalProperties: false,
      minProperties: 1,
    }),
    privacy: expect.objectContaining({
      type: "object",
      properties: expect.objectContaining({
        euMode: expect.any(Object),
        respectDoNotTrack: expect.any(Object),
      }),
      additionalProperties: false,
      minProperties: 1,
    }),
    blocking: expect.objectContaining({
      type: "object",
      minProperties: 1,
    }),
  });

  const systemHelp = help({ topic: "query_system", detail: "schema" });
  expect(systemHelp.schema).toMatchObject({
    oneOf: [
      {
        type: "object",
        properties: {
          type: { type: "string", const: "tasks" },
        },
        required: ["type"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          type: { type: "string", const: "task_runs" },
          taskKey: expect.objectContaining({ type: "string" }),
          status: expect.objectContaining({
            type: "string",
            enum: ["running", "success", "partial", "failed", "skipped"],
          }),
          limit: expect.objectContaining({
            type: "integer",
            minimum: 1,
            maximum: 100,
            default: 20,
          }),
          cursor: expect.objectContaining({ type: "string" }),
        },
        required: ["type"],
        additionalProperties: false,
      },
    ],
  });
  expect(Object.keys(systemHelp.schema.oneOf[0].properties)).toEqual(["type"]);

  const scopedHelp = help({ topic: "query_scoped_explore", detail: "schema" });
  expect(scopedHelp.schema).toMatchObject({
    type: "object",
    properties: {
      request: expect.objectContaining({
        type: "object",
        properties: expect.objectContaining({
          mode: expect.any(Object),
          subject: expect.any(Object),
          query: expect.objectContaining({
            oneOf: expect.any(Array),
          }),
        }),
      }),
      teamId: expect.any(Object),
    },
  });
  expect(
    scopedHelp.schema.properties.request.properties.query.oneOf.length,
  ).toBeGreaterThanOrEqual(5);
});

it("keeps query_system detailed help JSON Schema and execution validation in agreement", async () => {
  const systemHelpSchema = help({
    topic: "query_system",
    detail: "schema",
  }).schema as {
    oneOf: Array<{
      type: "object";
      properties: Record<
        string,
        {
          type?: string;
          const?: unknown;
          enum?: unknown[];
          minLength?: number;
          maxLength?: number;
          minimum?: number;
          maximum?: number;
        }
      >;
      required?: string[];
      additionalProperties?: boolean;
    }>;
  };

  function matchesProperty(
    value: unknown,
    prop: (typeof systemHelpSchema.oneOf)[number]["properties"][string],
  ): boolean {
    if ("const" in prop && value !== prop.const) return false;
    if (prop.enum && !prop.enum.includes(value)) return false;
    if (prop.type === "string") {
      if (typeof value !== "string") return false;
      if (prop.minLength !== undefined && value.length < prop.minLength)
        return false;
      if (prop.maxLength !== undefined && value.length > prop.maxLength)
        return false;
    } else if (prop.type === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value)) return false;
      if (prop.minimum !== undefined && value < prop.minimum) return false;
      if (prop.maximum !== undefined && value > prop.maximum) return false;
    }
    return true;
  }

  function matchesHelpSchema(input: Record<string, unknown>): boolean {
    const matched = systemHelpSchema.oneOf.filter((variant) => {
      for (const req of variant.required ?? []) {
        if (!(req in input)) return false;
      }
      for (const [key, val] of Object.entries(input)) {
        const prop = variant.properties[key];
        if (!prop) {
          if (variant.additionalProperties === false) return false;
          continue;
        }
        if (!matchesProperty(val, prop)) return false;
      }
      return true;
    });
    return matched.length === 1;
  }

  // Advertised tools/list schema remains flat while help schema is a strict discriminated union.
  const advertised = advertisedInput("query_system")[
    "~standard"
  ].jsonSchema.input({
    target: "draft-2020-12",
  }) as Record<string, unknown>;
  expect(advertised.type).toBe("object");
  expect(advertised).not.toHaveProperty("oneOf");
  expect(systemHelpSchema.oneOf).toHaveLength(2);

  const cases: Array<{
    label: string;
    input: Record<string, unknown>;
    expected: boolean;
  }> = [
    { label: "tasks bare", input: { type: "tasks" }, expected: true },
    {
      label: "tasks rejects taskKey",
      input: { type: "tasks", taskKey: "visit_hourly_rollup" },
      expected: false,
    },
    {
      label: "tasks rejects status",
      input: { type: "tasks", status: "failed" },
      expected: false,
    },
    {
      label: "tasks rejects limit",
      input: { type: "tasks", limit: 10 },
      expected: false,
    },
    {
      label: "tasks rejects cursor",
      input: { type: "tasks", cursor: "opaque" },
      expected: false,
    },
    {
      label: "tasks rejects unknown key",
      input: { type: "tasks", extra: true },
      expected: false,
    },
    { label: "task_runs bare", input: { type: "task_runs" }, expected: true },
    {
      label: "task_runs accepts taskKey",
      input: { type: "task_runs", taskKey: "visit_hourly_rollup" },
      expected: true,
    },
    {
      label: "task_runs accepts status",
      input: { type: "task_runs", status: "failed" },
      expected: true,
    },
    {
      label: "task_runs accepts limit",
      input: { type: "task_runs", limit: 10 },
      expected: true,
    },
    {
      label: "task_runs accepts cursor",
      input: { type: "task_runs", cursor: "opaque" },
      expected: true,
    },
    {
      label: "task_runs accepts all legal options",
      input: {
        type: "task_runs",
        taskKey: "visit_hourly_rollup",
        status: "partial",
        limit: 50,
        cursor: "opaque",
      },
      expected: true,
    },
    {
      label: "task_runs rejects invalid status",
      input: { type: "task_runs", status: "unknown" },
      expected: false,
    },
    {
      label: "task_runs rejects out-of-range limit",
      input: { type: "task_runs", limit: 101 },
      expected: false,
    },
    {
      label: "task_runs rejects unknown key",
      input: { type: "task_runs", extra: true },
      expected: false,
    },
  ];

  for (const { label, input, expected } of cases) {
    const helpValid = matchesHelpSchema(input);
    const executeValid = schemas.query_system.safeParse(input).success;
    const standardResult =
      await advertisedInput("query_system")["~standard"].validate(input);
    const advertisedValid = !("issues" in standardResult);
    expect(helpValid, `help schema: ${label}`).toBe(expected);
    expect(executeValid, `execute schema: ${label}`).toBe(expected);
    expect(advertisedValid, `advertised validate: ${label}`).toBe(expected);
  }
});

it("keeps update_site_settings detailed help JSON Schema and execution validation in agreement", async () => {
  type JsonSchemaNode = {
    type?: string;
    const?: unknown;
    enum?: unknown[];
    oneOf?: JsonSchemaNode[];
    properties?: Record<string, JsonSchemaNode>;
    required?: string[];
    additionalProperties?: boolean | JsonSchemaNode;
    propertyNames?: JsonSchemaNode;
    minProperties?: number;
    minLength?: number;
    maxLength?: number;
    minimum?: number;
    maximum?: number;
    items?: JsonSchemaNode;
    maxItems?: number;
  };

  function matchesJsonSchema(value: unknown, schema: JsonSchemaNode): boolean {
    if (schema.oneOf) {
      return (
        schema.oneOf.filter((branch) => matchesJsonSchema(value, branch))
          .length === 1
      );
    }
    if ("const" in schema && value !== schema.const) return false;
    if (schema.enum && !schema.enum.includes(value)) return false;

    if (schema.type === "string") {
      if (typeof value !== "string") return false;
      if (schema.minLength !== undefined && value.length < schema.minLength)
        return false;
      if (schema.maxLength !== undefined && value.length > schema.maxLength)
        return false;
    } else if (schema.type === "boolean") {
      if (typeof value !== "boolean") return false;
    } else if (schema.type === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value)) return false;
      if (schema.minimum !== undefined && value < schema.minimum) return false;
      if (schema.maximum !== undefined && value > schema.maximum) return false;
    } else if (schema.type === "array") {
      if (!Array.isArray(value)) return false;
      if (schema.maxItems !== undefined && value.length > schema.maxItems)
        return false;
      if (schema.items) {
        for (const item of value) {
          if (!matchesJsonSchema(item, schema.items)) return false;
        }
      }
    } else if (schema.type === "object") {
      if (typeof value !== "object" || value === null || Array.isArray(value))
        return false;
      const entries = Object.entries(value as Record<string, unknown>);
      if (
        schema.minProperties !== undefined &&
        entries.length < schema.minProperties
      ) {
        return false;
      }
      for (const req of schema.required ?? []) {
        if (!(req in (value as Record<string, unknown>))) return false;
      }
      for (const [key, entryValue] of entries) {
        if (
          schema.propertyNames &&
          !matchesJsonSchema(key, schema.propertyNames)
        ) {
          return false;
        }
        const propSchema = schema.properties?.[key];
        if (propSchema) {
          if (!matchesJsonSchema(entryValue, propSchema)) return false;
        } else if (schema.additionalProperties === false) {
          return false;
        } else if (
          schema.additionalProperties &&
          typeof schema.additionalProperties === "object"
        ) {
          if (!matchesJsonSchema(entryValue, schema.additionalProperties))
            return false;
        }
      }
    }

    return true;
  }

  const settingsHelpSchema = help({
    topic: "update_site_settings",
    detail: "schema",
  }).schema as JsonSchemaNode;

  // Advertised tools/list schema remains flat while detailed help.schema is a strict discriminated union.
  const advertised = advertisedInput("update_site_settings")[
    "~standard"
  ].jsonSchema.input({
    target: "draft-2020-12",
  }) as Record<string, unknown>;
  expect(advertised.type).toBe("object");
  expect(advertised).not.toHaveProperty("oneOf");
  expect(advertised).not.toHaveProperty("anyOf");
  expect(advertised).not.toHaveProperty("allOf");
  expect(JSON.stringify(advertised)).not.toContain('"$defs"');
  expect(JSON.stringify(advertised)).not.toContain('"$ref"');
  expect(settingsHelpSchema.oneOf).toHaveLength(3);

  const base = {
    subject: { type: "site", id: "s" },
    id: "s",
    expectedVersion: "v1",
  };

  const matrix: Array<{
    label: string;
    input: Record<string, unknown>;
    expected: boolean;
  }> = [
    // Legal payloads per variant
    {
      label: "tracking legal single field",
      input: { ...base, type: "tracking", data: { trackQuery: true } },
      expected: true,
    },
    {
      label: "tracking legal multiple fields with dryRun=false",
      input: {
        ...base,
        dryRun: false,
        type: "tracking",
        data: {
          trackingStrength: "smart",
          allowedDomains: ["example.com"],
          excludedPaths: ["/admin"],
        },
      },
      expected: true,
    },
    {
      label: "privacy legal single field",
      input: { ...base, type: "privacy", data: { euMode: true } },
      expected: true,
    },
    {
      label: "privacy legal both fields",
      input: {
        ...base,
        type: "privacy",
        data: { euMode: true, respectDoNotTrack: false },
      },
      expected: true,
    },
    {
      label: "blocking legal single field",
      input: {
        ...base,
        type: "blocking",
        data: { domains: ["spam.example"] },
      },
      expected: true,
    },
    {
      label: "blocking legal multiple fields",
      input: {
        ...base,
        type: "blocking",
        data: { countries: ["XX"], paths: ["/bot"] },
      },
      expected: true,
    },

    // Cross-variant invalid payloads
    {
      label: "tracking rejects privacy-only key (euMode)",
      input: { ...base, type: "tracking", data: { euMode: true } },
      expected: false,
    },
    {
      label: "tracking rejects blocking-only key (domains)",
      input: {
        ...base,
        type: "tracking",
        data: { domains: ["spam.example"] },
      },
      expected: false,
    },
    {
      label: "privacy rejects tracking-only key (trackQuery)",
      input: { ...base, type: "privacy", data: { trackQuery: true } },
      expected: false,
    },
    {
      label: "privacy rejects blocking-only key (paths)",
      input: { ...base, type: "privacy", data: { paths: ["/bot"] } },
      expected: false,
    },
    {
      label: "blocking rejects tracking-only key (trackQuery)",
      input: { ...base, type: "blocking", data: { trackQuery: true } },
      expected: false,
    },
    {
      label: "blocking rejects privacy-only key (euMode)",
      input: { ...base, type: "blocking", data: { euMode: true } },
      expected: false,
    },

    // Mixed valid + cross-variant invalid payloads
    {
      label: "tracking rejects mixed valid + privacy key",
      input: {
        ...base,
        type: "tracking",
        data: { trackQuery: true, euMode: true },
      },
      expected: false,
    },
    {
      label: "privacy rejects mixed valid + tracking key",
      input: {
        ...base,
        type: "privacy",
        data: { euMode: true, trackHash: false },
      },
      expected: false,
    },
    {
      label: "blocking rejects mixed valid + privacy key",
      input: {
        ...base,
        type: "blocking",
        data: { domains: ["spam.example"], euMode: true },
      },
      expected: false,
    },

    // Empty patch objects rejected across all three variants
    {
      label: "tracking rejects empty data",
      input: { ...base, type: "tracking", data: {} },
      expected: false,
    },
    {
      label: "privacy rejects empty data",
      input: { ...base, type: "privacy", data: {} },
      expected: false,
    },
    {
      label: "blocking rejects empty data",
      input: { ...base, type: "blocking", data: {} },
      expected: false,
    },

    // Invalid types, values, and envelope constraints
    {
      label: "tracking rejects invalid trackingStrength enum",
      input: {
        ...base,
        type: "tracking",
        data: { trackingStrength: "invalid" },
      },
      expected: false,
    },
    {
      label: "privacy rejects non-boolean euMode",
      input: { ...base, type: "privacy", data: { euMode: "yes" } },
      expected: false,
    },
    {
      label: "blocking rejects non-array rule value",
      input: { ...base, type: "blocking", data: { domains: "spam.example" } },
      expected: false,
    },
    {
      label: "blocking rejects unknown field name",
      input: { ...base, type: "blocking", data: { notAField: ["x"] } },
      expected: false,
    },
    {
      label: "rejects unknown top-level key",
      input: {
        ...base,
        type: "tracking",
        data: { trackQuery: true },
        unexpected: true,
      },
      expected: false,
    },
    {
      label: "rejects unknown variant type",
      input: { ...base, type: "unknown", data: { trackQuery: true } },
      expected: false,
    },
    {
      label: "rejects non-site subject",
      input: {
        ...base,
        subject: { type: "team", id: "t" },
        type: "privacy",
        data: { euMode: true },
      },
      expected: false,
    },
    {
      label: "rejects missing expectedVersion",
      input: {
        subject: { type: "site", id: "s" },
        id: "s",
        type: "privacy",
        data: { euMode: true },
      },
      expected: false,
    },
  ];

  for (const { label, input, expected } of matrix) {
    const helpValid = matchesJsonSchema(input, settingsHelpSchema);
    const executeValid = schemas.update_site_settings.safeParse(input).success;
    const standardResult = await advertisedInput("update_site_settings")[
      "~standard"
    ].validate(input);
    const advertisedValid = !("issues" in standardResult);
    expect(helpValid, `help schema: ${label}`).toBe(expected);
    expect(executeValid, `execute schema: ${label}`).toBe(expected);
    expect(advertisedValid, `advertised validate: ${label}`).toBe(expected);
  }
});

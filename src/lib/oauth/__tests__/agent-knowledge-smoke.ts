import { expect } from "vitest";

// This client uses only MCP JSON responses, never internal contract imports,
// database fixtures, or direct application service calls.
type Call = (name: string, args: object) => Promise<Record<string, any>>;

export async function runAgentKnowledgeWorkflow(call: Call) {
  const read: Call = async (name, args) => {
    const result = await call(name, args);
    expect(result.isError, name).not.toBe(true);
    return result.structuredContent;
  };
  const help = (topic: string, item?: string, detail = "full") =>
    read("get_help", { topic, ...(item ? { item } : {}), detail });
  const context = await read("get_context", {});
  expect(context.scopes).toContain("analysis:write");
  const index = await read("get_help", {});
  expect(index.tools).toContain("save_resource");
  const skill = await help("skills", "dashboard_creation");
  expect(skill.mcp.steps.length).toBeGreaterThan(2);
  expect(skill.missingTools).toEqual([]);
  const discovered = await read("discover", { type: "site", limit: 20 });
  const site = discovered.sites.find(
    (entry: Record<string, unknown>) => entry.domain === "example.org",
  );
  expect(site).toBeTruthy();
  const subject = { type: "site", id: site.id };
  const capabilities = await read("discover", {
    type: "capability",
    subject,
    limit: 100,
  });
  expect(capabilities.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "goal_summary", kind: "query" }),
    ]),
  );
  const pageGuide = await help("query", "pages");
  const pages = await read("query", {
    ...pageGuide.executeExample,
    subject,
    params: { limit: 5 },
  });
  const path = pages.data.items[0].pathname;
  expect(typeof path).toBe("string");
  const goalGuide = await help("resources", "goal");
  const goalCreate = {
    ...goalGuide.createExample,
    subject,
    data: {
      ...goalGuide.createExample.data,
      name: "Knowledge smoke conversion",
      filterDsl: "page.path eq " + JSON.stringify(path),
    },
  };
  const filter = await help("process_filter");
  expect(
    await read("process_filter", {
      ...filter.example,
      subject,
      filter: { type: "dsl", expression: goalCreate.data.filterDsl },
    }),
  ).toMatchObject({ valid: true, executed: false });
  await help("save_resource", "goal", "schema");
  expect(await read("save_resource", goalCreate)).toMatchObject({
    valid: true,
    executed: false,
  });
  const goal = await read("save_resource", {
    ...goalCreate,
    dryRun: false,
    idempotencyKey: "knowledge-smoke-goal-01",
  });
  const goalTarget = { subject, type: "goal", id: goal.data.id };
  const targets: object[] = [goalTarget];
  try {
    const goalQuery = await help("query", "goal_summary");
    const conversions = await read("query", {
      ...goalQuery.executeExample,
      subject,
      params: { goalId: goal.data.id },
    });
    const examples = await help("dashboard", "examples");
    const layout = await help("dashboard", "layout");
    await help("dashboard", "bindings");
    await help("dashboard", "data");
    const definitions = await read("discover", {
      type: "dashboard_definition",
      subject,
      search: "goal.converted",
    });
    const definition = definitions.items.find(
      (entry: Record<string, unknown>) => entry.id === "goal.converted",
    );
    expect(definition.mcpDataRead.site).toContain("scalar");
    const template = JSON.parse(
      JSON.stringify(examples.example).replaceAll("<site id>", site.id),
    );
    const config = template.data.config;
    const card = structuredClone(config.cards[0]);
    card.id = "conversion";
    card.title = "Observed page conversion";
    card.slots.value.type.definitionId = definition.id;
    card.slots.value.type.semanticParams = { basis: "sessions" };
    card.slots.value.bindings[0].id = "conversion-binding";
    card.slots.value.bindings[0].sourceParams = { goalId: goal.data.id };
    config.cards.push(card);
    config.layout.items.push({ cardId: card.id, size: "cube" });
    template.data.name = "Knowledge smoke dashboard";
    const bad = structuredClone(template);
    bad.data.config.layout.items.pop();
    const rejected = await call("save_resource", bad);
    expect(rejected.isError).toBe(true);
    const error = JSON.parse(rejected.content[0].text);
    expect(error.help).toBeTruthy();
    await read("get_help", error.help);
    expect(layout.sizes.cube).toBeTruthy();
    const preview = await read("save_resource", template);
    expect(preview).toMatchObject({
      valid: true,
      executed: false,
      preview: { cardCount: 4, versionReserved: false },
    });
    expect(
      preview.preview.layouts.map(
        (entry: Record<string, unknown>) => entry.columns,
      ),
    ).toEqual([2, 4, 6]);
    const saved = await read("save_resource", {
      ...template,
      dryRun: false,
      idempotencyKey: "knowledge-smoke-dashboard-01",
    });
    const dashboard = {
      subject: template.subject,
      type: template.type,
      id: saved.data.id,
    };
    targets.unshift(dashboard);
    const stored = await read("get_resource", {
      ...dashboard,
      includeConfig: true,
    });
    expect(stored.data.configVersion).toBe(2);
    expect(stored.data.config.cards).toHaveLength(4);
    for (const savedCard of stored.data.config.cards) {
      const result = await read("get_resource", {
        ...dashboard,
        view: "data",
        cardId: savedCard.id,
      });
      expect(result.data.status, savedCard.id).toBe("ok");
      expect(result.data.datasetEncoding).toBe("typed-dataset-refs-v1");
      if (savedCard.id === card.id) {
        const [{ datasetId }] = result.data.queries;
        expect(result.data.datasets).toContainEqual(
          expect.objectContaining({
            id: datasetId,
            totals: {
              value: {
                kind: "value",
                value: conversions.data.summary.sessions.converted,
              },
            },
          }),
        );
      }
    }
    const impact = await read("delete_resource", goalTarget);
    expect(impact.references).toMatchObject({
      complete: false,
      items: expect.arrayContaining([
        expect.objectContaining({ dashboardId: dashboard.id, cardId: card.id }),
      ]),
    });
  } finally {
    for (const target of targets) {
      const preview = await read("delete_resource", target);
      await read("delete_resource", {
        ...target,
        confirmId: preview.id,
        expectedVersion: preview.version,
      });
      expect((await call("get_resource", target)).isError).toBe(true);
    }
  }
}

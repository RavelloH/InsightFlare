// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";
import { argumentSchema, schemas, type Tool } from "@/lib/mcp/contract";
import { describeMcpError } from "@/lib/mcp/errors";
import { similarFields } from "@/lib/mcp/filter-issue";

const db = new DatabaseSync(":memory:");
db.exec(readFileSync("docs/schema.sql", "utf8"));
db.exec(`
  INSERT INTO users(id,email,username,name) VALUES('u','u@example.org','u','U');
  INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
  INSERT INTO sites(id,team_id,name,domain) VALUES('s','t','Site','site.example.org');
`);
afterAll(() => db.close());

const subject = { type: "site", id: "s" };
const execute = toolsFor(
  { DB: createSqliteD1Database(db), MAIN_SECRET: "test-secret" } as Env,
  {
    kind: "oauth",
    teamId: "t",
    siteIds: ["s"],
    userId: "u",
    grantId: "g",
    scopes: [
      "analytics:read",
      "analysis:read",
      "analysis:write",
      "analytics_detail:read",
      "journey:read",
    ],
  },
  new AbortController().signal,
);
/** The error of a call, as the client gets it. */
async function refused(tool: Tool, args: Record<string, unknown>) {
  const error = await execute(tool, args).then(
    () => Error("expected an error"),
    (reason: unknown) => reason,
  );
  return describeMcpError(error, tool, args, argumentSchema);
}
const query = (input: Record<string, unknown>) =>
  refused("query", { type: "traffic", mode: "validate", subject, ...input });
const dsl = (expression: string) => ({ type: "dsl", expression });

describe("filter errors", () => {
  it.each([
    ['country eq "X"', "unknown_field", 0, { suggestion: /geo\.country/ }],
    ['channel eq "X"', "unknown_field", 0, { suggestion: /traffic\.channel/ }],
    ['geo.country = "X"', "invalid_token", 12, { expected: /eq/ }],
    ["geo.country eq 'X'", "invalid_token", 15, { expected: /double quotes/ }],
    ['geo.country is "X"', "unknown_operator", 12, { expected: /notIn/ }],
    ['geo.country gt "X"', "operator_not_allowed", 12, { expected: /eq, neq/ }],
    ["geo.country eq 5", "invalid_string", 15, { expected: /double quotes/ }],
    ["foo(PAGE) gt 1", "unknown_function", 0, { expected: /countDistinct/ }],
  ])(
    "says what is wrong with %s",
    async (expression, reason, offset, texts) => {
      for (const result of [
        await query({ filter: dsl(expression) }),
        await refused("process_filter", {
          action: "validate",
          subject,
          filter: dsl(expression),
        }),
      ])
        expect(result).toMatchObject({
          code: "invalid_filter",
          issues: [
            {
              path: ["filter", "expression"],
              reason,
              offset,
              ...Object.fromEntries(
                Object.entries(texts).map(([key, text]) => [
                  key,
                  expect.stringMatching(text),
                ]),
              ),
            },
          ],
          help: { topic: "filter", item: "syntax", detail: "full" },
        });
    },
  );

  it("points to the filter with the error", async () => {
    expect(
      await refused("process_filter", {
        action: "combine",
        operator: "and",
        subject,
        filter: dsl('geo.country eq "JP"'),
        other: dsl('country eq "JP"'),
      }),
    ).toMatchObject({ issues: [{ path: ["other", "expression"] }] });
    expect(
      await query({
        compareTo: {
          timeRange: { kind: "preset", preset: "last_week" },
          filter: dsl('country eq "JP"'),
        },
        params: { metrics: ["views"] },
      }),
    ).toMatchObject({
      issues: [{ path: ["compareTo", "filter", "expression"] }],
    });
    const condition = (field: string) => ({
      kind: "condition",
      target: { kind: "field", field },
      operator: "eq",
      value: "JP",
    });
    expect(
      await query({
        filter: {
          type: "inline",
          expression: {
            kind: "and",
            children: [condition("geo.country"), condition("country")],
          },
        },
      }),
    ).toMatchObject({
      issues: [
        {
          path: ["filter", "expression", "children", 1, "target", "field"],
          reason: "unknown_field",
          suggestion: expect.stringContaining("geo.country"),
        },
      ],
    });
    expect(
      await query({
        view: undefined,
        type: "goal",
        params: { expression: 'country eq "JP"' },
      }),
    ).toMatchObject({
      issues: [{ path: ["params", "expression"], reason: "unknown_field" }],
    });
    expect(
      await query({ filter: { type: "saved", id: "missing" } }),
    ).toMatchObject({
      code: "invalid_filter",
      issues: [
        { path: ["filter", "id"], reason: "saved_filter_not_available" },
      ],
    });
    for (const type of ["goal", "saved_filter"])
      expect(
        await refused("save_resource", {
          subject,
          type,
          action: "create",
          data: { name: "Test", filterDsl: 'country eq "JP"' },
        }),
      ).toMatchObject({
        code: "invalid_filter",
        issues: [{ path: ["data", "filterDsl"], reason: "unknown_field" }],
      });
  });

  it.each([
    '$.name eq "x" AND geo.country eq "JP"',
    'geo.country eq "JP" AND $.name eq "x"',
  ])("keeps the place of an error in %s", async (expression) => {
    expect(await query({ filter: dsl(expression) })).toMatchObject({
      issues: [
        {
          reason: "invalid_context_member",
          offset: expression.indexOf("$.name"),
        },
      ],
    });
    const name = {
      kind: "condition",
      target: {
        kind: "member",
        object: { kind: "context-root", context: "current" },
        member: "name",
      },
      operator: "eq",
      value: "x",
    };
    const country = {
      kind: "condition",
      target: { kind: "field", field: "geo.country" },
      operator: "eq",
      value: "JP",
    };
    const children = expression.startsWith("$")
      ? [name, country]
      : [country, name];
    const { issues } = await query({
      filter: { type: "inline", expression: { kind: "and", children } },
    });
    expect(issues?.[0]?.path.slice(0, 4)).toEqual([
      "filter",
      "expression",
      "children",
      children.indexOf(name),
    ]);
  });

  it.each([
    // Unwrapping the first group changes which condition is refused.
    ['OR(time gt @now) AND time eq @now AND geo.country eq "JP"', "eq @now"],
    ["PAGE eq 1 AND OR(time gt @now)", "PAGE eq 1"],
    // The same condition is fine at the top and refused inside OR.
    ['(geo.country eq "JP" OR time gt @now) AND time gt @now', "time gt @now)"],
    [
      'geo.country eq "US" AND geo.country eq "JP" AND NOT NOT $.name eq "x"',
      "$.name",
    ],
  ])("finds the refused condition of %s", async (expression, place) => {
    const { issues } = await query({ filter: dsl(expression) });
    expect(issues).toMatchObject([{ offset: expression.indexOf(place) }]);
  });

  it("names the fields that the connection may not use", async () => {
    expect(
      await query({
        filter: dsl('geo.country eq "JP" AND user.id eq "private-value"'),
      }),
    ).toMatchObject({
      issues: [
        {
          reason: "field_not_allowed",
          suggestion: expect.stringMatching(/may not filter by user\.id\. /),
        },
      ],
    });
  });

  it("ranks similar fields and stays silent without one", () => {
    const fields = new Set(["geo.country", "client.deviceType", "utm.source"]);
    expect(similarFields("Country", fields)).toEqual(["geo.country"]);
    expect(similarFields("device_type", fields)).toEqual(["client.deviceType"]);
    expect(similarFields("device", fields)).toEqual(["client.deviceType"]);
    expect(similarFields("x", fields)).toEqual([]);
    expect(similarFields("...", fields)).toEqual([]);
    expect(similarFields("somethingelse", fields)).toEqual([]);
  });
});

describe("parameter errors", () => {
  it.each([
    [
      { view: "breakdown", params: { dimension: "country" } },
      {
        path: ["params", "dimension"],
        reason: "invalid_value",
        allowed: expect.arrayContaining(["geo.country", "client.os"]),
      },
    ],
    [
      { view: "breakdown", params: { dimension: "geo.country", limit: 500 } },
      {
        path: ["params", "limit"],
        reason: "too_big",
        expected: "integer 1 to 100",
      },
    ],
    [
      { view: "breakdown", params: { dimension: "geo.country", by: 1 } },
      {
        path: ["params"],
        reason: "unrecognized_keys",
        allowed: ["dimension", "limit", "cursor"],
      },
    ],
    [
      { type: "session_paths", params: { start: "/pricing" } },
      {
        path: ["params", "start"],
        reason: "custom",
        expected: "page:/path or event:custom:name",
      },
    ],
    [
      { resultFields: ["views", "views"] },
      {
        path: ["resultFields"],
        reason: "custom",
        expected: "Use each field once",
      },
    ],
    [
      {
        filter: {
          type: "inline",
          expression: {
            kind: "condition",
            target: {
              kind: "reducer",
              reducer: "nth",
              index: 0,
              input: { kind: "entity-root", entity: "page" },
            },
            operator: "exists",
          },
        },
      },
      {
        path: ["filter", "expression", "target", "index"],
        reason: "too_small",
        expected: "integer at least 1",
      },
    ],
    [
      { type: "attribution", params: {} },
      {
        path: ["params", "conversion"],
        reason: "required",
        expected: expect.stringContaining("{kind:goal, goalId:string}"),
      },
    ],
    [
      { filter: "x" },
      {
        path: ["filter"],
        reason: "invalid_type",
        expected:
          "{type:inline, expression:object} | {type:dsl, expression:string} | {type:saved, id:string}",
      },
    ],
    [
      { timeRange: { kind: "days" } },
      {
        path: ["timeRange", "kind"],
        reason: "invalid_union",
        allowed: ["absolute", "preset"],
      },
    ],
    [
      { compareTo: { timeRange: { kind: "last" } } },
      {
        path: ["compareTo", "timeRange", "kind"],
        reason: "invalid_union",
        allowed: ["absolute", "preset", "previous"],
      },
    ],
    [
      {
        view: "pages",
        compareTo: { timeRange: { kind: "previous" } },
        params: { sort: { by: "delta" } },
      },
      {
        path: ["params", "sort", "by"],
        reason: "invalid_value",
        allowed: expect.arrayContaining(["change.views.absolute", "key"]),
      },
    ],
    [
      { timeRange: { kind: "absolute", from: "2026-01-01", to: "x" } },
      {
        path: ["timeRange", "from"],
        reason: "invalid_format",
        expected: "time such as 2026-01-31T00:00:00Z",
      },
    ],
  ])("says what %j takes", async (input, issue) => {
    const result = await query(input);
    expect(result.code).toBe("invalid_params");
    expect(result.issues?.[0]).toEqual(issue);
  });

  it("describes the shape of nested Explore parameters", async () => {
    const { issues } = await query({
      type: "explore",
      params: {
        source: "event",
        grain: "event",
        measures: [{ id: "a", operation: "count" }],
        sort: { by: "a" },
        comparison: { timeRange: {} },
      },
    });
    expect(issues).toEqual(
      expect.arrayContaining([
        {
          path: ["params", "sort", "id"],
          reason: "required",
          expected: "string",
        },
        {
          path: ["params", "sort"],
          reason: "unrecognized_keys",
          allowed: ["id", "direction"],
        },
        {
          path: ["params", "comparison"],
          reason: "unrecognized_keys",
          allowed: ["referenceTimeRange"],
        },
      ]),
    );
  });

  it("explains each query of a batch", async () => {
    const result = await execute("query_batch", {
      queries: [
        {
          id: "a",
          type: "traffic",
          view: "breakdown",
          subject,
          params: { dimension: "country" },
        },
      ],
    });
    expect(result).toMatchObject({
      results: [
        {
          id: "a",
          ok: false,
          issues: [{ allowed: expect.arrayContaining(["geo.country"]) }],
        },
      ],
    });
  });

  it("calls a field missing only if the path is that of an argument", async () => {
    const reasonOf = async (tool: Tool, args: Record<string, unknown>) =>
      (await refused(tool, args)).issues?.[0]?.reason;
    expect(await reasonOf("process_filter", {})).toBe("required");
    expect(
      await reasonOf("save_resource", {
        subject,
        type: "goal",
        action: "create",
        data: { name: 5, filterDsl: 'geo.country eq "JP"' },
      }),
    ).toBe("invalid_type");
  });

  it("has no hint from the schema of a write, whose data is checked elsewhere", () => {
    for (const tool of ["save_resource", "update_site_settings"])
      expect(argumentSchema(tool, {}, ["type"])).toBeUndefined();
    expect(argumentSchema("unknown", {}, [])).toBeUndefined();
    expect(argumentSchema("discover", {}, ["type"])).toMatchObject({
      depth: 1,
    });
  });
});

describe("arguments that do not go together", () => {
  const timeRange = { kind: "preset", preset: "last_7_days" };
  const filter = dsl('geo.country eq "JP"');
  const relatedTo = { type: "visitor", id: "v" };
  it.each([
    [{ type: "session", filter }, "filter", /sessionPath=\{\}/],
    [{ type: "visitor", filter }, "filter", /type=event/],
    [{ type: "event", filter, relatedTo }, "filter", /Omit filter/],
    [{ type: "session", eventKey: "custom:a" }, "eventKey", /type=event/],
    [{ type: "visitor", sessionPath: {} }, "sessionPath", /type=session/],
    [{ type: "event", refundStatus: "none" }, "refundStatus", /type=order/],
  ])("names the argument of %j", async (input, key, suggestion) => {
    expect(
      await refused("search_records", { subject, timeRange, ...input }),
    ).toMatchObject({
      code: "invalid_input",
      issues: [{ path: [key], suggestion: expect.stringMatching(suggestion) }],
    });
  });

  it("filters sessions the way the error says", async () => {
    await expect(
      execute("search_records", {
        subject,
        timeRange,
        type: "session",
        filter,
        sessionPath: {},
      }),
    ).resolves.toMatchObject({ data: [] });
  });

  it("asks process_filter for what the action needs", async () => {
    const input = { subject, filter };
    expect(
      await refused("process_filter", { ...input, action: "combine" }),
    ).toMatchObject({
      issues: [
        { path: ["other"], reason: "required" },
        { path: ["operator"], reason: "required" },
      ],
    });
    expect(
      await refused("process_filter", {
        ...input,
        action: "validate",
        operator: "and",
      }),
    ).toMatchObject({
      issues: [{ path: ["operator"], reason: "not_supported_for_action" }],
    });
  });
});

describe("privacy of errors", () => {
  const SECRET = "Zq7Secret";
  it("never repeats a part of the input", async () => {
    const calls: [Tool, Record<string, unknown>][] = [
      ...[
        `${SECRET} eq "a"`,
        `geo.${SECRET} eq "${SECRET}"`,
        `geo.country ${SECRET} "a"`,
        `geo.country eq ${SECRET}`,
        `geo.country eq '${SECRET}'`,
        `${SECRET}(PAGE) gt 1`,
        `EVENT { $.${SECRET} eq "a" } exists`,
        `event.payload("${SECRET}") eq "a"`,
        `$${SECRET} eq 1`,
      ].map((text): [Tool, Record<string, unknown>] => [
        "query",
        { type: "traffic", mode: "validate", subject, filter: dsl(text) },
      ]),
      [
        "query",
        {
          type: "traffic",
          view: "breakdown",
          subject,
          params: { dimension: SECRET, [SECRET]: SECRET },
        },
      ],
      ["query", { type: "traffic", subject, timeRange: SECRET, [SECRET]: 1 }],
      [
        "query",
        { type: "traffic", subject, filter: { type: SECRET, id: SECRET } },
      ],
      ["search_records", { type: SECRET, subject, eventKey: SECRET }],
      ["discover", { type: SECRET }],
      [
        "save_resource",
        {
          subject,
          type: "goal",
          action: "create",
          data: { name: SECRET, filterDsl: `${SECRET} eq "a"` },
        },
      ],
    ];
    for (const [tool, args] of calls) {
      const result = await refused(tool, args);
      expect(result.issues?.length, JSON.stringify(args)).toBeGreaterThan(0);
      expect(JSON.stringify(result)).not.toContain(SECRET);
    }
  });

  it("shows the text of a custom rule only if the rule is marked as public", () => {
    const issues = (rule: Parameters<z.ZodString["refine"]>[1]) => {
      const parsed = z
        .object({ name: z.string().refine(() => false, rule) })
        .safeParse({ name: "x" });
      return describeMcpError(parsed.error, "query", {}, argumentSchema).issues;
    };
    expect(issues({ message: SECRET })).toEqual([
      { path: ["name"], reason: "custom" },
    ]);
    expect(issues({ message: SECRET, params: { expected: "a name" } })).toEqual(
      [{ path: ["name"], reason: "custom", expected: "a name" }],
    );
  });

  it("keeps errors short", async () => {
    for (const tool of Object.keys(schemas) as Tool[]) {
      const args = { type: 1, subject: 1, timeRange: 1, filter: 1, extra: 1 };
      const parsed = schemas[tool].safeParse(args);
      if (parsed.success) continue;
      expect(
        JSON.stringify(
          describeMcpError(parsed.error, tool, args, argumentSchema),
        ).length,
      ).toBeLessThan(5000);
    }
  });
});

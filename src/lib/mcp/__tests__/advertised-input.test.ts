// @vitest-environment node
import { describe, expect, it } from "vitest";

import { advertisedInput } from "@/lib/mcp/advertised-input";
import { schemas, type Tool } from "@/lib/mcp/contract";

const names = Object.keys(schemas) as Tool[];
const advertised = (name: Tool) =>
  advertisedInput(name)["~standard"].jsonSchema.input({
    target: "draft-2020-12",
  });
const size = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;

describe("the MCP tool list", () => {
  it("leaves room in one response for every tool", () => {
    const total = names.reduce((sum, name) => sum + size(advertised(name)), 0);
    // A response holds 64 KiB. Move details to get_help before raising this.
    expect(total).toBeLessThan(20 * 1024);
    for (const name of names)
      expect(size(advertised(name)), name).toBeLessThan(5 * 1024);
  });

  it("emits strict object schemas without top-level unions or $defs/$ref", () => {
    for (const name of names) {
      const short = advertised(name) as Record<string, unknown>;
      const serialized = JSON.stringify(short);
      expect(short.type, name).toBe("object");
      expect(
        typeof short.properties === "object" &&
          short.properties !== null &&
          !Array.isArray(short.properties),
        name,
      ).toBe(true);
      expect(short, name).not.toHaveProperty("oneOf");
      expect(short, name).not.toHaveProperty("anyOf");
      expect(short, name).not.toHaveProperty("allOf");
      expect(serialized, name).not.toContain('"$defs"');
      expect(serialized, name).not.toContain('"$ref"');
    }
  });

  it("keeps every parameter and every way to write a filter", () => {
    for (const name of names) {
      const full = schemas[name]["~standard"].jsonSchema.input({
        target: "draft-2020-12",
      }) as {
        properties?: Record<string, unknown>;
        required?: string[];
        oneOf?: Array<{
          properties?: Record<string, unknown>;
          required?: string[];
        }>;
      };
      const short = advertised(name);
      if (Array.isArray(full.oneOf)) {
        const unionKeys = [
          ...new Set(
            full.oneOf.flatMap((branch) =>
              Object.keys(branch.properties ?? {}),
            ),
          ),
        ];
        const sharedRequired = (full.oneOf[0]?.required ?? []).filter((key) =>
          full.oneOf!.every((branch) => branch.required?.includes(key)),
        );
        expect(Object.keys(short.properties ?? {}), name).toEqual(unionKeys);
        expect(short.required, name).toEqual(sharedRequired);
      } else {
        expect(Object.keys(short.properties ?? {}), name).toEqual(
          Object.keys(full.properties ?? {}),
        );
        expect(short.required, name).toEqual(full.required);
      }
    }
    const { filter } = advertised("query").properties as Record<
      string,
      { oneOf: { properties: Record<string, object> }[] }
    >;
    expect(filter!.oneOf.map(({ properties }) => properties.type)).toEqual(
      ["inline", "dsl", "saved"].map((type) =>
        expect.objectContaining({ const: type }),
      ),
    );
    expect(filter!.oneOf[0]!.properties.expression).toMatchObject({
      type: "object",
      description: expect.stringContaining("get_help"),
    });
  });

  it("refers to the query tool for what a batch shares with it", async () => {
    const { queries } = advertised("query_batch").properties as Record<
      string,
      { items: { properties: Record<string, object>; required: string[] } }
    >;
    const { properties, required } = queries!.items;
    expect(Object.keys(properties).sort()).toEqual(
      ["id", ...Object.keys(schemas.query.shape)].sort(),
    );
    expect(required).toEqual(expect.arrayContaining(["id", "type", "subject"]));
    expect(properties.filter).toEqual({ description: "As in the query tool." });
    const query = {
      id: "a",
      type: "traffic",
      subject: { type: "site", id: "s" },
    };
    const validate = (more: object) =>
      advertisedInput("query_batch")["~standard"].validate({
        queries: [{ ...query, ...more }],
      });
    expect(await validate({ scope: "session" })).not.toHaveProperty("issues");
    expect(await validate({ scope: "unknown" })).toHaveProperty("issues");
  });

  it("still validates calls against the complete schema", async () => {
    const validate = (expression: unknown) =>
      advertisedInput("process_filter")["~standard"].validate({
        subject: { type: "site", id: "s" },
        action: "validate",
        filter: { type: "inline", expression },
      });
    expect(
      await validate({
        kind: "condition",
        target: { kind: "field", field: "geo.country" },
        operator: "eq",
        value: "JP",
      }),
    ).not.toHaveProperty("issues");
    expect(await validate({ kind: "unknown" })).toHaveProperty("issues");

    const validateSettings = (input: unknown) =>
      advertisedInput("update_site_settings")["~standard"].validate(input);
    const baseSettings = {
      subject: { type: "site", id: "s" },
      id: "s",
      expectedVersion: "v1",
    };
    expect(
      await validateSettings({
        ...baseSettings,
        type: "tracking",
        data: { trackQuery: true },
      }),
    ).not.toHaveProperty("issues");
    // Mismatched type/data payload (privacy key under tracking)
    expect(
      await validateSettings({
        ...baseSettings,
        type: "tracking",
        data: { euMode: true },
      }),
    ).toHaveProperty("issues");
    // Unknown key in data and at top level
    expect(
      await validateSettings({
        ...baseSettings,
        type: "privacy",
        data: { unknownField: true },
      }),
    ).toHaveProperty("issues");
    expect(
      await validateSettings({
        ...baseSettings,
        type: "privacy",
        data: { euMode: true },
        extraKey: true,
      }),
    ).toHaveProperty("issues");
    // Empty blocking patch rejected
    expect(
      await validateSettings({
        ...baseSettings,
        type: "blocking",
        data: {},
      }),
    ).toHaveProperty("issues");

    const validateSystem = (input: unknown) =>
      advertisedInput("query_system")["~standard"].validate(input);
    expect(await validateSystem({ type: "tasks" })).toEqual({
      value: { type: "tasks" },
    });
    expect(await validateSystem({ type: "task_runs" })).toEqual({
      value: { type: "task_runs", limit: 20 },
    });
    for (const invalid of [
      { type: "tasks", taskKey: "visit_hourly_rollup" },
      { type: "tasks", status: "failed" },
      { type: "tasks", limit: 10 },
      { type: "tasks", cursor: "abc" },
      { type: "tasks", unknownKey: true },
    ]) {
      expect(await validateSystem(invalid)).toHaveProperty("issues");
    }
  });
});

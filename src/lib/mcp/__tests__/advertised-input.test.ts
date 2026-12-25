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
    expect(total).toBeLessThan(32 * 1024);
    for (const name of names)
      expect(size(advertised(name)), name).toBeLessThan(5 * 1024);
  });

  it("keeps every parameter and every way to write a filter", () => {
    for (const name of names) {
      const full = schemas[name]["~standard"].jsonSchema.input({
        target: "draft-2020-12",
      });
      const short = advertised(name);
      expect(Object.keys(short.properties ?? {})).toEqual(
        Object.keys(full.properties ?? {}),
      );
      expect(short.required).toEqual(full.required);
      // Nothing may point at a definition that was left out.
      for (const [, id] of JSON.stringify(short).matchAll(
        /"#\/\$defs\/([^"]+)"/g,
      ))
        expect(short.$defs).toHaveProperty([id!]);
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
  });
});

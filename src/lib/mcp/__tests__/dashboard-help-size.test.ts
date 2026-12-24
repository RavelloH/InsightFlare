import { describe, expect, it } from "vitest";

import { describeMcpTool } from "@/lib/mcp/analytics";

const principal = {
  kind: "oauth" as const,
  scopes: ["analytics:read", "analysis:read", "analysis:write"],
};
const read = (topic: string, item: string, detail = "schema", more = {}) =>
  describeMcpTool(principal, { topic, item, detail, ...more }) as unknown as {
    schemaModules: { help: { item: string } }[];
    cardPresets: { items: { id: string }[]; hasMore: boolean };
  };
const bytes = (value: unknown) => JSON.stringify(value).length;

describe("what it costs to learn how to write a dashboard", () => {
  it("answers each question in a few kilobytes", () => {
    const pending = ["dashboard"];
    const sizes: Record<string, number> = {};
    while (pending.length) {
      const item = pending.pop()!;
      if (item in sizes) continue;
      const help = read("save_resource", item);
      sizes[item] = bytes(help);
      pending.push(...help.schemaModules.map((entry) => entry.help.item));
    }
    // Every kind of query, step and chart is reachable on its own.
    expect(Object.keys(sizes).length).toBeGreaterThan(20);
    for (const [item, size] of Object.entries(sizes))
      expect(size, item).toBeLessThanOrEqual(10_500);
    expect(bytes(read("dashboard", "canvas_v2", "full"))).toBeLessThan(13_000);
    expect(bytes(read("dashboard", "card_presets", "brief"))).toBeLessThan(
      7_000,
    );
    expect(bytes(read("dashboard", "templates", "full"))).toBeLessThan(6_000);
  });

  it("does not describe the older card format", () => {
    expect(JSON.stringify(read("save_resource", "dashboard"))).not.toContain(
      '"slots"',
    );
  });

  it("finds a card preset by what it is about", () => {
    const { items } = read("dashboard", "card_presets", "full", {
      search: "goal conversion",
    }).cardPresets;
    expect(items.map(({ id }) => id)).toContain("goal-rate");
    expect(items[0]).toMatchObject({
      answers: expect.arrayContaining([
        expect.objectContaining({ id: "goal", kind: "goal" }),
      ]),
    });
  });
});

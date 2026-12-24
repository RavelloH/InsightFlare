import { describe, expect, it } from "vitest";

import { createPathDiagram } from "@/components/dashboard/site-pages/attribution/path-diagram";
import { compositionColors } from "@/components/dashboard/site-pages/revenue/revenue-trend";
import type { AttributionFlow } from "@/lib/attribution/paths";

const flow = (
  position: number,
  source: string | null,
  target: string | null,
  conversions: number,
): AttributionFlow => ({
  position,
  source,
  target,
  conversions,
  grossMinor: String(conversions * 100),
});
const labels = {
  channel: (value: string) => value.toUpperCase(),
  other: "Other",
  earlier: "Earlier",
  conversion: "Conversion",
  position: (position: number) => `#${position}`,
};
const describeLink = (conversions: number, gross: bigint) => [
  { label: "gross", value: `${conversions}/${gross}` },
];

describe("createPathDiagram", () => {
  it("ends in the conversion and starts with the longest path", () => {
    const colors = new Map([
      ["email", "green"],
      ["direct", "blue"],
    ]);
    const diagram = createPathDiagram(
      [
        flow(5, null, "email", 1),
        flow(4, "email", "direct", 1),
        flow(1, "direct", null, 4),
      ],
      colors,
      labels,
      describeLink,
    );
    expect(diagram.columnLabels).toEqual(["#5", "#4", "#3", "#2", "#1", ""]);
    expect(diagram.links.map(({ source, target }) => [source, target])).toEqual(
      [
        ["5:earlier", "4:value:email"],
        ["4:value:email", "3:value:direct"],
        ["1:value:direct", "conversion"],
      ],
    );
    const node = (id: string) => diagram.nodes.find((item) => item.id === id);
    expect(node("5:earlier")).toMatchObject({ column: 0, label: "Earlier" });
    expect(node("4:value:email")).toMatchObject({
      column: 1,
      label: "EMAIL",
      color: "green",
    });
    expect(node("conversion")).toMatchObject({ column: 5 });
    // Every end of a link is a node.
    for (const { source, target } of diagram.links)
      expect([node(source), node(target)]).not.toContain(undefined);
  });

  it("adds up channels without a colour", () => {
    const { links } = createPathDiagram(
      [
        flow(2, "a", "email", 2),
        flow(2, "b", "email", 3),
        flow(1, "email", null, 5),
      ],
      new Map([["email", "green"]]),
      labels,
      describeLink,
    );
    expect(links).toEqual([
      {
        source: "2:other",
        target: "1:value:email",
        value: 5,
        details: [{ label: "gross", value: "5/500" }],
      },
      {
        source: "1:value:email",
        target: "conversion",
        value: 5,
        details: [{ label: "gross", value: "5/500" }],
      },
    ]);
  });

  it("is empty without flows", () => {
    expect(createPathDiagram([], new Map(), labels, describeLink)).toEqual({
      nodes: [],
      links: [],
      columnLabels: [],
    });
  });
});

describe("compositionColors", () => {
  it("gives the largest values a colour, then those of the comparison", () => {
    const items = (...values: (string | null)[]) =>
      values.map((value) => ({ value }));
    const colors = compositionColors(
      items("a", null, "b"),
      items("b", "c", "d", "e", "f", "g", "h"),
    );
    expect([...colors.keys()]).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
    expect(new Set(colors.values()).size).toBe(7);
  });
});

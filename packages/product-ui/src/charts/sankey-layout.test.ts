import { describe, expect, it } from "vitest";

import { layoutSankey } from "./sankey-layout";

const box = {
  width: 410,
  height: 200,
  nodeWidth: 10,
  gap: 10,
  labelHeight: 14,
};
const nodes = [
  { id: "a0", column: 0 },
  { id: "a1", column: 1 },
  { id: "b1", column: 1 },
  { id: "end", column: 2 },
];
const links = [
  { source: "a0", target: "b1", value: 20 },
  { source: "a0", target: "a1", value: 10 },
  { source: "a1", target: "end", value: 60 },
  { source: "b1", target: "end", value: 30 },
];

const ends = (path: string) =>
  path
    .match(/^M([\d.]+),([\d.]+)C.* ([\d.]+),([\d.]+)$/)!
    .slice(1)
    .map(Number);

describe("layoutSankey", () => {
  it("uses one scale and fills the height with the fullest column", () => {
    const layout = layoutSankey(nodes, links, box);
    const node = (id: string) => layout.nodes.find((item) => item.id === id)!;
    // What starts at a node counts as well as what reaches it.
    expect(layout.nodes.map(({ value }) => value)).toEqual([30, 60, 30, 90]);
    const scale = node("end").height / 90;
    for (const item of layout.nodes)
      expect(item.height).toBeCloseTo(item.value * scale, 6);
    expect(node("a1").y).toBeCloseTo(0, 4);
    expect(node("b1").y + node("b1").height).toBeCloseTo(200, 4);
    expect(layout.nodes.map(({ x }) => x)).toEqual([0, 200, 200, 400]);
  });

  it("stacks bands without overlap, in the order of their other ends", () => {
    const layout = layoutSankey(nodes, links, box);
    const node = (id: string) => layout.nodes.find((item) => item.id === id)!;
    const [toB, toA] = layout.links;
    const [, yB] = ends(toB!.path);
    const [, yA] = ends(toA!.path);
    expect(yA).toBeCloseTo(node("a0").y + toA!.width / 2, 1);
    expect(yB).toBeCloseTo(node("a0").y + toA!.width + toB!.width / 2, 1);
    expect(ends(toB!.path)[2]).toBe(200);
  });

  it("keeps room for labels of small nodes and stays inside the height", () => {
    const many = Array.from({ length: 6 }, (_, index) => ({
      id: `n${index}`,
      column: 0,
    }));
    const layout = layoutSankey(
      [...many, { id: "end", column: 1 }],
      many.map(({ id }, index) => ({
        source: id,
        target: "end",
        value: index ? 1 : 1000,
      })),
      box,
    );
    const middles = layout.nodes
      .filter(({ column }) => column === 0)
      .map(({ y, height }) => y + height / 2);
    middles.slice(2).forEach((middle, index) => {
      expect(middle - middles[index + 1]!).toBeGreaterThanOrEqual(14);
    });
    for (const { y, height } of layout.nodes) {
      expect(y).toBeGreaterThanOrEqual(-0.001);
      expect(y + height).toBeLessThanOrEqual(200.001);
    }
  });

  it("leaves out what has no value", () => {
    expect(layoutSankey(nodes, [], box)).toEqual({ nodes: [], links: [] });
    const layout = layoutSankey(
      [...nodes, { id: "unused", column: 0 }],
      [...links, { source: "unknown", target: "end", value: 5 }],
      box,
    );
    expect(layout.nodes.some(({ id }) => id === "unused")).toBe(false);
    expect(layout.links).toHaveLength(4);
  });
});

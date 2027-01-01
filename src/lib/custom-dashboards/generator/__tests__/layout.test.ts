import { describe, expect, it } from "vitest";

import {
  arrangeCards,
  type LayoutCard,
} from "@/lib/custom-dashboards/generator/layout";

const card = (
  key: string,
  section: number,
  sizes: LayoutCard["sizes"],
  group = key,
): LayoutCard => ({ key, section, group, sizes });

describe("where the cards go", () => {
  it("never makes a number wider to close a gap", () => {
    for (let count = 1; count <= 12; count++) {
      const cards = Array.from({ length: count }, (_, index) =>
        card(`k${index}`, 0, ["cube"]),
      );
      const placed = arrangeCards(cards);
      expect(placed.map(({ key }) => key)).toEqual(cards.map(({ key }) => key));
      expect(new Set(placed.map(({ size }) => size))).toEqual(
        new Set(["cube"]),
      );
    }
  });

  it("puts numbers first and cards about one thing together", () => {
    const placed = arrangeCards([
      card("by-a", 2, ["tall", "bigCube"], "a"),
      card("a", 0, ["cube"], "a"),
      card("b", 0, ["cube"], "b"),
      card("a-day", 1, ["fat"], "a"),
      card("b-day", 1, ["fat"], "b"),
      card("by-b", 2, ["tall", "bigCube"], "b"),
    ]);
    expect(placed.slice(0, 2).map(({ key }) => key)).toEqual(["a", "b"]);
    expect(placed).toHaveLength(6);
    expect(arrangeCards([])).toEqual([]);
  });
});

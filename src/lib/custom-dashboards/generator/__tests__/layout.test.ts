import { describe, expect, it } from "vitest";

import {
  arrangeCards,
  type LayoutCard,
} from "@/lib/custom-dashboards/generator/layout";

import { emptyCellsOf } from "./support";

const card = (
  key: string,
  section: number,
  sizes: LayoutCard["sizes"],
  group = key,
): LayoutCard => ({ key, section, group, sizes });

const NUMBER = ["cube", "fat"] as const;
const TREND = ["fat", "bigCube"] as const;
const BARS = ["tall", "bigCube"] as const;
const empties = (cards: readonly LayoutCard[]) => {
  const { cards: placed, overrides } = arrangeCards(cards);
  return emptyCellsOf({
    baseColumns: 6,
    items: placed.map(({ key, size }) => ({ cardId: key, size })),
    overrides: overrides as Record<
      string,
      { order: string[]; sizes: Record<string, "cube"> }
    >,
  });
};

describe("where the cards go", () => {
  it("makes one number wider at most, and only an odd one", () => {
    for (let count = 1; count <= 12; count++) {
      const cards = Array.from({ length: count }, (_, index) =>
        card(`k${index}`, 0, NUMBER),
      );
      const { cards: placed } = arrangeCards(cards);
      expect(placed.map(({ key }) => key).sort()).toEqual(
        cards.map(({ key }) => key).sort(),
      );
      expect(
        placed.filter(({ size }) => size === "fat").length,
      ).toBeLessThanOrEqual(count % 2);
    }
  });

  it("leaves no cell empty at any width", () => {
    const day = (key: string) => card(key, 1, TREND);
    const by = (key: string) => card(key, 2, BARS);
    const number = (key: string) => card(key, 0, NUMBER);
    for (const cards of [
      [number("a"), day("b"), day("c"), by("d"), by("e")],
      [number("a"), day("b"), day("c"), by("d"), by("e"), by("f")],
      [number("a"), number("b"), number("c"), day("d"), by("e"), by("f")],
      [
        ...["a", "b", "c", "d", "e"].map(number),
        ...["f", "g"].map(day),
        ...["h", "i", "j", "k"].map(by),
      ],
    ])
      expect(empties(cards)).toEqual([0, 0, 0]);
  });

  it("keeps the size that somebody chose", () => {
    const { cards, overrides } = arrangeCards([
      card("a", 0, ["cube"]),
      card("b", 1, ["fat"]),
      card("c", 2, ["tall"]),
    ]);
    expect(
      Object.fromEntries(cards.map(({ key, size }) => [key, size])),
    ).toEqual({ a: "cube", b: "fat", c: "tall" });
    for (const { sizes } of Object.values(overrides)) expect(sizes).toEqual({});
  });

  it("puts numbers first and cards about one thing together", () => {
    const input = [
      card("by-a", 2, BARS, "a"),
      card("a", 0, NUMBER, "a"),
      card("b", 0, NUMBER, "b"),
      card("a-day", 1, TREND, "a"),
      card("b-day", 1, TREND, "b"),
      card("by-b", 2, BARS, "b"),
    ];
    const { cards } = arrangeCards(input);
    expect(cards.slice(0, 2).map(({ key }) => key)).toEqual(["a", "b"]);
    expect(cards).toHaveLength(6);
    expect(arrangeCards(input)).toEqual(arrangeCards(input));
    expect(arrangeCards([])).toEqual({ cards: [], overrides: {} });
  });
});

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
  it("makes an odd number wider, and two more only to fill a row", () => {
    for (let count = 1; count <= 12; count++) {
      const cards = Array.from({ length: count }, (_, index) =>
        card(`k${index}`, 0, NUMBER),
      );
      const { cards: placed } = arrangeCards(cards);
      expect(placed.map(({ key }) => key).sort()).toEqual(
        cards.map(({ key }) => key).sort(),
      );
      const wide = placed.filter(({ size }) => size === "fat").length;
      expect(wide).toBeLessThanOrEqual((count % 2) + 2);
      if (count % 6 === 0 || count % 6 === 5)
        expect(wide).toBeLessThanOrEqual(count % 2);
      // Seven or eight numbers alone leave more open than that closes.
      if (count > 2 && count !== 7 && count !== 8)
        expect(empties(cards)[0]).toBe(0);
    }
  });

  it("does not go on looking for what cannot be filled", () => {
    const cards = Array.from({ length: 38 }, (_, index) =>
      card(`k${index}`, 0, NUMBER),
    );
    // Thirty-eight of them, and two cells more where two are wider.
    expect(empties(cards)[0]).toBe(2);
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

  it("fills a page of three cards, and uses a spare size only for a gap", () => {
    expect(
      empties([
        card("a", 0, NUMBER),
        card("b", 0, NUMBER),
        card("c", 1, TREND),
      ]),
    ).toEqual([0, 0, 0]);
    const few = {
      ...card("d", 2, ["fat"]),
      spare: ["tall", "bigCube"] as const,
    };
    const sizeOf = (cards: readonly LayoutCard[]) =>
      arrangeCards(cards).cards.find(({ key }) => key === "d")!.size;
    expect(sizeOf([card("a", 1, ["fat"]), card("b", 1, ["fat"]), few])).toBe(
      "fat",
    );
    const open = [
      card("a", 0, ["cube"]),
      card("b", 0, ["cube"]),
      card("c", 1, ["fat"]),
      card("e", 2, ["bigCube"]),
      few,
    ];
    expect(sizeOf(open)).toBe("bigCube");
    expect(empties(open)).toEqual([0, 0, 0]);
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

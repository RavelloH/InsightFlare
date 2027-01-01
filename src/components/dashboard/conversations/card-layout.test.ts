import { describe, expect, it } from "vitest";

import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";

import { layOutCards } from "./card-layout";

const cards = (...sizes: CardSize[]) =>
  sizes.map((size, index) => ({ id: index, size }));
const spans = (count: number) =>
  layOutCards(cards(...Array.from({ length: count }, () => "cube" as const)));

describe("the layout of cards in an answer", () => {
  it.each([
    [1, [12], [12]],
    [2, [6, 6], [6, 6]],
    [3, [4, 4, 4], [6, 6, 12]],
    [4, [3, 3, 3, 3], [6, 6, 6, 6]],
    [5, [4, 4, 4, 6, 6], [6, 6, 6, 6, 12]],
    [6, [4, 4, 4, 4, 4, 4], [6, 6, 6, 6, 6, 6]],
    [7, [3, 3, 3, 3, 4, 4, 4], [6, 6, 6, 6, 6, 6, 12]],
  ])("fills the rows with %i small cards", (count, page, panel) => {
    const placed = spans(count);
    expect(placed.map((card) => card.page)).toEqual(page);
    expect(placed.map((card) => card.panel)).toEqual(panel);
  });

  it("puts small cards together around wide ones", () => {
    const placed = layOutCards(
      cards("fat", "cube", "bigCube", "cube", "tall", "cube", "tall"),
    );
    expect(placed.map(({ id, page, panel }) => [id, page, panel])).toEqual([
      [0, 12, 12],
      [1, 4, 6],
      [3, 4, 6],
      [5, 4, 12],
      [2, 12, 12],
      [4, 6, 12],
      [6, 6, 12],
    ]);
  });
});

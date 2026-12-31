import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";

/** Rows are made of twelve columns, which halves, thirds and quarters share. */
const COLUMNS = 12;

/** The width of each of `count` cards, so that they leave no gap in a row. */
function widths(count: number, perRow: number): number[] {
  const rows = Math.ceil(count / perRow);
  return Array.from({ length: rows }, (_, row) => {
    // The first rows take one more where the cards do not divide evenly.
    const cards = Math.floor(count / rows) + (row < count % rows ? 1 : 0);
    return Array.from({ length: cards }, () => COLUMNS / cards);
  }).flat();
}

/** How many stand side by side, on the page and in the panel. */
const SIDE_BY_SIDE: Partial<Record<CardSize, [page: number, panel: number]>> = {
  cube: [4, 2],
  tall: [3, 1],
};

/**
 * Cards that do not fill a row stand together, where the first of their size
 * is. The others take a row of their own.
 */
export function layOutCards<T extends { size: CardSize }>(
  cards: readonly T[],
): (T & { page: number; panel: number })[] {
  const placed = new Set<CardSize>();
  return cards.flatMap((card) => {
    const together = SIDE_BY_SIDE[card.size];
    if (!together) return [{ ...card, page: COLUMNS, panel: COLUMNS }];
    if (placed.has(card.size)) return [];
    placed.add(card.size);
    const group = cards.filter(({ size }) => size === card.size);
    const page = widths(group.length, together[0]);
    const panel = widths(group.length, together[1]);
    return group.map((item, index) => ({
      ...item,
      page: page[index]!,
      panel: panel[index]!,
    }));
  });
}

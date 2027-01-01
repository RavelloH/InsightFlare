/** Where the cards go: what matters first, what belongs together side by side,
 * and no card larger than it reads well at. */
import {
  BASE_LAYOUT_COLUMNS,
  type CardSize,
} from "@/lib/custom-dashboards/contract/sizes";
import { solveLayout } from "@/lib/custom-dashboards/layout/solver";

export interface LayoutCard {
  readonly key: string;
  /** Earlier sections are read first. */
  readonly section: number;
  /** Cards about the same thing stay together. */
  readonly group: string;
  /** The sizes it may take to close a gap, the one it wants first. */
  readonly sizes: readonly CardSize[];
}
export interface ArrangedCard {
  readonly key: string;
  readonly size: CardSize;
}

/** How far a card may leave its place, and how often the best move is taken. */
const REACH = 3;
const MAX_MOVES = 16;
const COST = {
  /** An empty cell with a card below it. */
  hole: 4,
  /** An empty cell at the end, which is no fault. */
  tail: 0.5,
  /** The same on a narrower screen. */
  narrow: 0.75,
  /** For each place a card is away from its own. */
  moved: 1,
  /** More than a hole: a gap is no reason for a card to change. */
  resized: 5,
  /** A later section before an earlier one. */
  section: 3,
} as const;

function gaps(cards: readonly ArrangedCard[], columns: number) {
  const { placements, rows } = solveLayout(
    cards.map(({ key, size }) => ({ cardId: key, size })),
    columns,
  );
  const taken = Array.from({ length: columns }, () => new Set<number>());
  for (const card of placements)
    for (let x = card.x; x < card.x + card.columns; x++)
      for (let y = card.y; y < card.y + card.rows; y++) taken[x]!.add(y);
  let holes = 0;
  let tail = 0;
  for (const column of taken) {
    const last = Math.max(-1, ...column);
    holes += last + 1 - column.size;
    tail += rows - 1 - last;
  }
  return { holes, tail };
}

/** The same cards always end up in the same places. */
export function arrangeCards(cards: readonly LayoutCard[]): ArrangedCard[] {
  const groups = new Map<string, number>();
  for (const { group } of cards)
    if (!groups.has(group)) groups.set(group, groups.size);
  const wanted = cards
    .map((card, index) => ({ card, index }))
    .sort(
      (a, b) =>
        a.card.section - b.card.section ||
        groups.get(a.card.group)! - groups.get(b.card.group)! ||
        a.index - b.index,
    )
    .map(({ card }, place) => ({ ...card, place, size: card.sizes[0]! }));
  type Placed = (typeof wanted)[number];
  const cost = (list: readonly Placed[]) => {
    const wide = gaps(list, BASE_LAYOUT_COLUMNS);
    const narrow = gaps(list, 4);
    return (
      wide.holes * COST.hole +
      wide.tail * COST.tail +
      narrow.holes * COST.narrow +
      list.reduce(
        (sum, card, index) =>
          sum +
          Math.abs(card.place - index) * COST.moved +
          (card.size === card.sizes[0] ? 0 : COST.resized) +
          (index && list[index - 1]!.section > card.section ? COST.section : 0),
        0,
      )
    );
  };
  let best = wanted;
  let least = cost(best);
  for (let move = 0; move < MAX_MOVES; move++) {
    let next: Placed[] | undefined;
    const consider = (list: Placed[]) => {
      const value = cost(list);
      // Only a clear gain counts, so that equal ones never alternate.
      if (value < least - 1e-9) {
        least = value;
        next = list;
      }
    };
    for (const [index, card] of best.entries()) {
      const rest = best.filter((_, at) => at !== index);
      for (let to = index - REACH; to <= index + REACH; to++)
        if (to !== index && to >= 0 && to <= rest.length)
          consider([...rest.slice(0, to), card, ...rest.slice(to)]);
      for (const size of card.sizes)
        if (size !== card.size)
          consider(
            best.map((entry, at) =>
              at === index ? { ...entry, size } : entry,
            ),
          );
    }
    if (!next) break;
    best = next;
  }
  return best.map(({ key, size }) => ({ key, size }));
}

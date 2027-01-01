/** Where the cards go: what matters first, what belongs together side by side,
 * no cell left empty at any width, and no card larger than it reads well at. */
import {
  BASE_LAYOUT_COLUMNS,
  CARD_SIZE_SPANS,
  type CardSize,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  DEFAULT_BACKFILL_ROWS,
  solveLayout,
} from "@/lib/custom-dashboards/layout/solver";

export interface LayoutCard {
  readonly key: string;
  /** Earlier sections are read first. */
  readonly section: number;
  /** Cards about the same thing stay together. */
  readonly group: string;
  /** The sizes it may take to close a gap, the one it wants first. */
  readonly sizes: readonly CardSize[];
  /** Others that are better than a gap, and only than that. */
  readonly spare?: readonly CardSize[];
  /** What more room is worth to it, 0 to 1: a long title is cut off in one
   * column. */
  readonly roomy?: number;
}
export interface ArrangedCard {
  readonly key: string;
  readonly size: CardSize;
}
/** The cards on a narrower screen, as far as they differ from the widest. */
export interface ArrangedOverride {
  readonly order: readonly string[];
  readonly sizes: Readonly<Record<string, CardSize>>;
}
export interface Arranged {
  readonly cards: readonly ArrangedCard[];
  readonly overrides: Readonly<Partial<Record<"4" | "2", ArrangedOverride>>>;
}

/** How many of the next cards may come now. */
const REACH = 5;
/** How many ways are followed for each number of cells that the last row would
 * be left with, and how many when these leave a gap. */
const WAYS = [12, 40, 160] as const;
const COST = {
  /** An empty cell, wherever it is. */
  empty: 40,
  /** The same on a narrower screen, which can have an order of its own. */
  narrow: 4,
  /** For each place a card is away from its own. */
  moved: 1,
  /**
   * A card at another size that it can be read at, by the size it wants.
   */
  resized: { cube: 12, fat: 8, tall: 5, bigCube: 5 },
  /** What a card that uses the room gets back of that. */
  roomy: 6,
  /** A later section before an earlier one. */
  section: 3,
} as const;

/** More cards than these are not gone through in the most ways: that takes long
 * enough to be felt. */
const MANY = 24;

interface Wanted extends LayoutCard {
  readonly size: CardSize;
}
/** Cards that are placed from the top, a row of cells as bits. */
interface Way {
  readonly placed: readonly Wanted[];
  /** The places of the cards that are still to come. */
  readonly left: readonly number[];
  readonly cells: readonly number[];
  /** The row of the last card. */
  readonly row: number;
  /** How many cells the cards take more than they would at their own sizes. */
  readonly grown: number;
  /** How many cards that want one cell have more. */
  readonly widened: number;
  readonly cost: number;
}

const areaOf = (size: CardSize) =>
  CARD_SIZE_SPANS[size].columns * CARD_SIZE_SPANS[size].rows;

const emptyCells = (cells: readonly number[], columns: number, until: number) =>
  cells.slice(0, Math.max(0, until)).reduce((sum, bits) => {
    let empty = columns;
    for (let rest = bits; rest; rest &= rest - 1) empty--;
    return sum + empty;
  }, 0);

/** Puts a card where `solveLayout` will put it after the same ones. */
function put(way: Way, size: CardSize, columns: number) {
  const span = CARD_SIZE_SPANS[size];
  const width = Math.min(span.columns, columns);
  for (let y = Math.max(0, way.row - DEFAULT_BACKFILL_ROWS); ; y++)
    for (let x = 0; x + width <= columns; x++) {
      const bits = ((1 << width) - 1) << x;
      let free = true;
      for (let row = y; row < y + span.rows; row++)
        if ((way.cells[row] ?? 0) & bits) free = false;
      if (!free) continue;
      const cells = [...way.cells];
      for (let row = y; row < y + span.rows; row++)
        cells[row] = (cells[row] ?? 0) | bits;
      return { cells, row: y };
    }
}

// All sizes but one cell are even, so that an odd number of single cells
// always leaves one empty. Only then one of them may be wider, and two more
// where a row stays open all the same.
const mostWider = (wanted: readonly Wanted[], loose: boolean) =>
  (wanted.filter(({ sizes }) => sizes[0] === "cube").length % 2) +
  (loose ? 2 : 0);
const isWider = ({ sizes }: Wanted, size: CardSize) =>
  sizes[0] === "cube" && size !== "cube";

/** The fewest cells that stay empty in any way, because no choice of sizes
 * comes to full rows. */
function leastEmpty(
  wanted: readonly Wanted[],
  columns: number,
  loose: boolean,
) {
  const wide = mostWider(wanted, loose);
  // What is over a full row, for each number of cards that are wider.
  let reached = new Set([0]);
  for (const card of wanted) {
    const next = new Set<number>();
    for (const entry of reached)
      for (const size of new Set([card.size, ...card.sizes])) {
        const widened =
          Math.floor(entry / columns) + Number(isWider(card, size));
        if (widened <= wide)
          next.add(
            widened * columns + (((entry % columns) + areaOf(size)) % columns),
          );
      }
    reached = next;
  }
  return Math.min(
    ...[...reached].map((entry) => (columns - (entry % columns)) % columns),
  );
}

/** The best ways to lay out the cards, the best one first. */
function waysOf(
  wanted: readonly Wanted[],
  columns: number,
  most: number,
  loose: boolean,
): Way[] {
  const wide = mostWider(wanted, loose);
  let ways: Way[] = [
    {
      placed: [],
      left: wanted.map((_, at) => at),
      cells: [],
      row: 0,
      grown: 0,
      widened: 0,
      cost: 0,
    },
  ];
  for (let index = 0; index < wanted.length; index++) {
    const next = new Map<string, Way & { readonly rank: number }>();
    for (const way of ways)
      for (const at of way.left.slice(0, REACH)) {
        const card = wanted[at]!;
        for (const size of new Set([card.size, ...card.sizes])) {
          const wider = isWider(card, size);
          const widened = way.widened + Number(wider);
          if (widened > wide) continue;
          const { cells, row } = put(way, size, columns);
          const before = way.placed.at(-1);
          const cost =
            way.cost +
            Math.abs(at - index) * COST.moved +
            (size === card.size ? 0 : COST.resized[card.size]) -
            (wider ? (card.roomy ?? 0) * COST.roomy : 0) +
            (before && before.section > card.section ? COST.section : 0);
          const left = way.left.filter((entry) => entry !== at);
          // No later card reaches the cells above these rows.
          const settled = left.length
            ? row - DEFAULT_BACKFILL_ROWS
            : cells.length;
          const rank = cost + emptyCells(cells, columns, settled) * COST.empty;
          // What follows depends only on the cells and on what is left.
          const key = `${left}|${row}|${cells}|${card.section}|${widened}`;
          const grown = way.grown + areaOf(size) - areaOf(card.size);
          const known = next.get(key);
          if (!known || rank < known.rank)
            next.set(key, {
              placed: [...way.placed, { ...card, size }],
              left,
              cells,
              row,
              grown,
              widened,
              cost,
              rank,
            });
        }
      }
    // A card that grows early pays off at the very end only, when the last row
    // is full. So each remainder keeps its own best ways.
    const kept = new Map<number, number>();
    ways = [...next.values()]
      .sort((a, b) => a.rank - b.rank)
      .filter(({ grown }) => {
        const rest = ((grown % columns) + columns) % columns;
        kept.set(rest, (kept.get(rest) ?? 0) + 1);
        return kept.get(rest)! <= most;
      });
  }
  return ways;
}

function emptyAt(cards: readonly Wanted[], columns: number) {
  const { placements, rows } = solveLayout(
    cards.map(({ key, size }) => ({ cardId: key, size })),
    columns,
  );
  return placements.reduce(
    (empty, card) => empty - card.columns * card.rows,
    rows * columns,
  );
}

/** The best way at a width, by what it costs at this and `others`. */
function bestOf(
  wanted: readonly Wanted[],
  columns: number,
  loose: boolean,
  others: readonly number[] = [],
) {
  let best: readonly Wanted[] = wanted;
  const least = leastEmpty(wanted, columns, loose);
  for (const most of WAYS) {
    if (most === WAYS[2] && wanted.length > MANY) break;
    let lowest = Infinity;
    for (const { placed, cost } of waysOf(wanted, columns, most, loose)) {
      const total = others.reduce(
        (sum, other) => sum + emptyAt(placed, other) * COST.narrow,
        cost + emptyAt(placed, columns) * COST.empty,
      );
      // Only a clear gain counts, so that equal ones never alternate.
      if (total >= lowest) continue;
      lowest = total;
      best = placed;
    }
    if (emptyAt(best, columns) <= least) break;
  }
  return best;
}

/** The same cards always end up in the same places. */
export function arrangeCards(cards: readonly LayoutCard[]): Arranged {
  const { empty, ...first } = arrange(cards);
  if (!empty) return first;
  const { empty: still, ...second } = arrange(
    cards.map((card) => ({
      ...card,
      sizes: [...new Set([...card.sizes, ...(card.spare ?? [])])],
    })),
    true,
  );
  return still < empty ? second : first;
}

function arrange(
  cards: readonly LayoutCard[],
  loose = false,
): Arranged & { readonly empty: number } {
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
    .map(({ card }) => ({ ...card, size: card.sizes[0]! }));
  const wide = bestOf(wanted, BASE_LAYOUT_COLUMNS, loose, [4, 2]);
  const overrides: Partial<Record<"4" | "2", ArrangedOverride>> = {};
  let left = emptyAt(wide, BASE_LAYOUT_COLUMNS);
  for (const columns of [4, 2] as const) {
    const empty = emptyAt(wide, columns);
    if (!empty) continue;
    const own = bestOf(wide, columns, loose);
    left += Math.min(empty, emptyAt(own, columns));
    if (emptyAt(own, columns) >= empty) continue;
    const sizes = new Map(wide.map(({ key, size }) => [key, size]));
    overrides[`${columns}`] = {
      order: own.map(({ key }) => key),
      sizes: Object.fromEntries(
        own
          .filter(({ key, size }) => size !== sizes.get(key))
          .map(({ key, size }) => [key, size]),
      ),
    };
  }
  return {
    cards: wide.map(({ key, size }) => ({ key, size })),
    overrides,
    empty: left,
  };
}

import type {
  DashboardLayout,
  LayoutItem,
} from "@/lib/custom-dashboards/contract/config";
import {
  BASE_LAYOUT_COLUMNS,
  CARD_SIZE_SPANS,
  type CardSize,
  isCardSize,
  type LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";

export interface PlacedCard {
  readonly cardId: string;
  readonly size: CardSize;
  /** Zero-based cell coordinates. */
  readonly x: number;
  readonly y: number;
  readonly columns: number;
  readonly rows: number;
}

export interface SolvedLayout {
  readonly columns: number;
  readonly rows: number;
  readonly placements: readonly PlacedCard[];
}

export interface SolveOptions {
  /**
   * How many rows above the previous card a later card may jump back into to
   * fill a hole. 0 keeps strict reading order; larger values pack tighter but
   * let cards drift visually earlier than their position in the list.
   */
  readonly backfillRows?: number;
}

export const DEFAULT_BACKFILL_ROWS = 1;

/**
 * Deterministic first-fit placement on a fixed-width, unbounded-height
 * square grid. Every card is placed exactly once, never overlaps and never
 * leaves the grid; sizes are never changed to close gaps. O(cards × cells).
 */
export function solveLayout(
  items: readonly LayoutItem[],
  columns: number,
  options: SolveOptions = {},
): SolvedLayout {
  if (!Number.isInteger(columns) || columns < 2)
    throw new RangeError("layouts need at least two columns");
  const backfillRows = Math.max(
    0,
    Math.floor(options.backfillRows ?? DEFAULT_BACKFILL_ROWS),
  );
  const occupied: boolean[][] = [];
  const isFree = (x: number, y: number, w: number, h: number) => {
    for (let row = y; row < y + h; row++) {
      const cells = occupied[row];
      if (!cells) continue;
      for (let column = x; column < x + w; column++)
        if (cells[column]) return false;
    }
    return true;
  };
  const occupy = (x: number, y: number, w: number, h: number) => {
    for (let row = y; row < y + h; row++) {
      const cells = (occupied[row] ??= new Array<boolean>(columns).fill(false));
      for (let column = x; column < x + w; column++) cells[column] = true;
    }
  };

  const placements: PlacedCard[] = [];
  let cursor = { x: 0, y: 0 };
  let rows = 0;
  for (const item of items) {
    const span = CARD_SIZE_SPANS[item.size];
    const w = Math.min(span.columns, columns);
    const h = span.rows;
    const startRow = Math.max(0, cursor.y - backfillRows);
    let placed: { x: number; y: number } | null = null;
    // Terminates: a row below every occupied cell is always free.
    for (let y = startRow; placed === null; y++) {
      for (let x = 0; x + w <= columns; x++) {
        // Strict order inside the cursor row and below; holes above it are
        // only reachable within the backfill window.
        if (y === cursor.y && x < cursor.x && backfillRows === 0) continue;
        if (isFree(x, y, w, h)) {
          placed = { x, y };
          break;
        }
      }
    }
    occupy(placed.x, placed.y, w, h);
    placements.push({
      cardId: item.cardId,
      size: item.size,
      x: placed.x,
      y: placed.y,
      columns: w,
      rows: h,
    });
    cursor = placed;
    rows = Math.max(rows, placed.y + h);
  }
  return { columns, rows, placements };
}

/**
 * The items to lay out at `columns`: the base order and sizes, with the
 * stored override for that column count reconciled against the current
 * cards (unknown/duplicate ids dropped, new cards appended in base order,
 * invalid sizes ignored). Only the base column count is never overridden.
 */
export function effectiveLayoutItems(
  layout: DashboardLayout,
  columns: LayoutColumnCount,
): LayoutItem[] {
  const base = layout.items;
  if (columns === BASE_LAYOUT_COLUMNS) return base.map((item) => ({ ...item }));
  const override = layout.overrides[String(columns)];
  if (!override) return base.map((item) => ({ ...item }));
  const byId = new Map(base.map((item) => [item.cardId, item]));
  const ordered: LayoutItem[] = [];
  const seen = new Set<string>();
  for (const cardId of override.order ?? []) {
    const item = byId.get(cardId);
    if (!item || seen.has(cardId)) continue;
    seen.add(cardId);
    ordered.push(item);
  }
  for (const item of base) if (!seen.has(item.cardId)) ordered.push(item);
  return ordered.map((item) => {
    const size = override.sizes[item.cardId];
    return { cardId: item.cardId, size: isCardSize(size) ? size : item.size };
  });
}

/** True when `columns` follows the base layout (no stored customization). */
export function isAutomaticLayout(
  layout: DashboardLayout,
  columns: LayoutColumnCount,
): boolean {
  return columns === BASE_LAYOUT_COLUMNS || !layout.overrides[String(columns)];
}

export interface ColumnBreakpoints {
  /** Below this container width the grid uses two columns. */
  readonly fourColumnsMinWidth: number;
  /** At or above this width the grid uses six columns; Infinity disables. */
  readonly sixColumnsMinWidth: number;
}

export const DEFAULT_COLUMN_BREAKPOINTS: ColumnBreakpoints = {
  fourColumnsMinWidth: 720,
  sixColumnsMinWidth: 1680,
};

/** Picks the column count from the grid's own width, not the viewport. */
export function columnsForWidth(
  width: number,
  breakpoints: ColumnBreakpoints = DEFAULT_COLUMN_BREAKPOINTS,
): LayoutColumnCount {
  if (width >= breakpoints.sixColumnsMinWidth) return 6;
  if (width >= breakpoints.fourColumnsMinWidth) return 4;
  return 2;
}

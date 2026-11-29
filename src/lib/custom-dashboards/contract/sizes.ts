/**
 * The four card footprints on the square dashboard grid. Users pick one of
 * these; cards never resize freely. `bigCube` is NeutralPress' `bigCube4`.
 */
export const CARD_SIZES = ["cube", "fat", "tall", "bigCube"] as const;
export type CardSize = (typeof CARD_SIZES)[number];

export interface CardSpan {
  readonly columns: number;
  readonly rows: number;
}

export const CARD_SIZE_SPANS: Readonly<Record<CardSize, CardSpan>> = {
  cube: { columns: 1, rows: 1 },
  fat: { columns: 2, rows: 1 },
  tall: { columns: 1, rows: 2 },
  bigCube: { columns: 2, rows: 2 },
};

export function isCardSize(value: unknown): value is CardSize {
  return (
    typeof value === "string" &&
    (CARD_SIZES as readonly string[]).includes(value)
  );
}

/** Column counts a layout can be viewed at. 6 (desktop) is the authored base layout. */
export const LAYOUT_COLUMN_COUNTS = [2, 4, 6] as const;
export type LayoutColumnCount = (typeof LAYOUT_COLUMN_COUNTS)[number];
export const BASE_LAYOUT_COLUMNS: LayoutColumnCount = 6;

export function isLayoutColumnCount(
  value: unknown,
): value is LayoutColumnCount {
  return (
    typeof value === "number" &&
    (LAYOUT_COLUMN_COUNTS as readonly number[]).includes(value)
  );
}

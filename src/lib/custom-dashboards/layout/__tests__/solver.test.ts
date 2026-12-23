import { describe, expect, it } from "vitest";

import type {
  DashboardLayout,
  LayoutItem,
} from "@/lib/custom-dashboards/contract/config";
import {
  CARD_SIZES,
  type CardSize,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  columnsForWidth,
  effectiveLayoutItems,
  isAutomaticLayout,
  type SolvedLayout,
  solveLayout,
} from "@/lib/custom-dashboards/layout/solver";

const items = (...sizes: CardSize[]): LayoutItem[] =>
  sizes.map((size, index) => ({ cardId: `c${index}`, size }));

const at = (layout: SolvedLayout) =>
  layout.placements.map(({ cardId, x, y }) => `${cardId}@${x},${y}`);

function assertValid(layout: SolvedLayout, input: readonly LayoutItem[]) {
  expect(layout.placements.map((p) => p.cardId)).toEqual(
    input.map((item) => item.cardId),
  );
  const cells = new Set<string>();
  for (const p of layout.placements) {
    expect(p.x).toBeGreaterThanOrEqual(0);
    expect(p.y).toBeGreaterThanOrEqual(0);
    expect(p.x + p.columns).toBeLessThanOrEqual(layout.columns);
    expect(p.y + p.rows).toBeLessThanOrEqual(layout.rows);
    for (let y = p.y; y < p.y + p.rows; y++)
      for (let x = p.x; x < p.x + p.columns; x++) {
        const key = `${x},${y}`;
        expect(cells.has(key), `overlap at ${key}`).toBe(false);
        cells.add(key);
      }
  }
}

/** Small deterministic PRNG so failures are reproducible. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("solveLayout", () => {
  it("reproduces the Cloudflare-style analytics grid at four columns", () => {
    const layout = solveLayout(
      items("cube", "cube", "bigCube", "fat", "cube", "cube", "cube", "cube"),
      4,
    );
    expect(at(layout)).toEqual([
      "c0@0,0",
      "c1@1,0",
      "c2@2,0",
      "c3@0,1",
      "c4@0,2",
      "c5@1,2",
      "c6@2,2",
      "c7@3,2",
    ]);
    expect(layout.rows).toBe(3);
  });

  it("fills a hole one row back but not further", () => {
    // fat leaves two cells on row 0; the tall card pushes the next fat down.
    const input = items("cube", "tall", "fat", "cube", "cube");
    const packed = solveLayout(input, 4);
    expect(at(packed)).toEqual([
      "c0@0,0",
      "c1@1,0",
      "c2@2,0",
      "c3@0,1",
      "c4@2,1",
    ]);
    const strict = solveLayout(input, 4, { backfillRows: 0 });
    assertValid(strict, input);
    // Strict order never places a later card before an earlier one.
    const order = strict.placements.map((p) => p.y * 4 + p.x);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("keeps every size legal on narrow two-column grids", () => {
    const input = items("bigCube", "cube", "tall", "fat", "cube");
    const layout = solveLayout(input, 2);
    assertValid(layout, input);
    expect(at(layout)).toEqual([
      "c0@0,0",
      "c1@0,2",
      "c2@1,2",
      "c3@0,4",
      "c4@0,3",
    ]);
  });

  it("returns an empty grid for no cards and rejects single-column grids", () => {
    expect(solveLayout([], 4)).toEqual({ columns: 4, rows: 0, placements: [] });
    expect(() => solveLayout(items("cube"), 1)).toThrow(RangeError);
  });

  it("never overlaps, drops, or leaves the grid for random sequences", () => {
    const next = random(42);
    for (let run = 0; run < 120; run++) {
      const count = Math.floor(next() * 40);
      const input = Array.from({ length: count }, (_, index) => ({
        cardId: `r${run}-${index}`,
        size: CARD_SIZES[Math.floor(next() * CARD_SIZES.length)] as CardSize,
      }));
      for (const columns of [2, 4, 6])
        for (const backfillRows of [0, 1, 3]) {
          const layout = solveLayout(input, columns, { backfillRows });
          assertValid(layout, input);
          expect(solveLayout(input, columns, { backfillRows })).toEqual(layout);
        }
    }
  }, 20_000);
});

describe("effectiveLayoutItems", () => {
  const layout: DashboardLayout = {
    baseColumns: 6,
    items: items("cube", "fat", "bigCube"),
    overrides: {
      "2": {
        order: ["c2", "ghost", "c0", "c2"],
        sizes: { c2: "fat", ghost: "cube" },
      },
    },
  };

  it("reconciles overrides with the current cards", () => {
    expect(effectiveLayoutItems(layout, 2)).toEqual([
      { cardId: "c2", size: "fat" },
      { cardId: "c0", size: "cube" },
      { cardId: "c1", size: "fat" },
    ]);
    expect(isAutomaticLayout(layout, 2)).toBe(false);
  });

  it("uses the base layout at the base and un-overridden column counts", () => {
    expect(effectiveLayoutItems(layout, 4)).toEqual(layout.items);
    expect(effectiveLayoutItems(layout, 6)).toEqual(layout.items);
    expect(isAutomaticLayout(layout, 6)).toBe(true);
    expect(isAutomaticLayout(layout, 4)).toBe(true);
  });

  it("keeps the base order when an override only changes sizes", () => {
    const sizesOnly: DashboardLayout = {
      ...layout,
      overrides: { "4": { sizes: { c0: "bigCube" } } },
    };
    expect(effectiveLayoutItems(sizesOnly, 4).map((i) => i.cardId)).toEqual([
      "c0",
      "c1",
      "c2",
    ]);
    expect(effectiveLayoutItems(sizesOnly, 4)[0]?.size).toBe("bigCube");
  });
});

describe("columnsForWidth", () => {
  it("chooses columns from the container width", () => {
    expect(columnsForWidth(360)).toBe(2);
    expect(columnsForWidth(599)).toBe(2);
    expect(columnsForWidth(600)).toBe(4);
    expect(columnsForWidth(960)).toBe(4);
    expect(columnsForWidth(1079)).toBe(4);
    expect(columnsForWidth(1080)).toBe(6);
    expect(
      columnsForWidth(4000, {
        fourColumnsMinWidth: 720,
        sixColumnsMinWidth: Number.POSITIVE_INFINITY,
      }),
    ).toBe(4);
  });
});

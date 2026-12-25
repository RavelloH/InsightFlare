import { useEffect, useRef, useState } from "react";
import { type QueryKey, useQueryClient } from "@tanstack/react-query";

import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";

/** The server merges up to four analyses into one statement. */
const MERGED_GROUP_SIZE = 4;
/** One row of the grid, for reads that the server cannot merge. */
const SEPARATE_GROUP_SIZE = 2;
const NEAR_VIEWPORT_MARGIN = "400px 0px";
/** Cards that someone scrolls past within this time are not read. */
const SCROLL_REST_MS = 200;

// The database limits its work within ten seconds and not only the number of
// queries. These pages share the limit, also when someone switches between them.
const BUDGET_PERIOD_MS = 10_000;
const BUDGET_MS = 4_000;
/** Cards on the screen wait no longer than this, however busy it was. */
const VISIBLE_PAUSE_MS = 1_000;
const RECHECK_MS = 500;
let recentReads: { readonly endedAt: number; readonly duration: number }[] = [];

function recordRead(startedAt: number, endedAt: number): void {
  recentReads.push({ endedAt, duration: endedAt - startedAt });
}

/** How long the next group waits, if it takes as long as the last one. */
function pauseBeforeRead(now: number, visible: boolean): number {
  recentReads = recentReads.filter(
    (read) => read.endedAt + BUDGET_PERIOD_MS > now,
  );
  const last = recentReads.at(-1);
  if (!last) return 0;
  const used = recentReads.reduce((sum, read) => sum + read.duration, 0);
  if (used + last.duration <= BUDGET_MS) return 0;
  const free = recentReads[0]!.endedAt + BUDGET_PERIOD_MS;
  return Math.max(
    0,
    (visible ? Math.min(free, last.endedAt + VISIBLE_PAUSE_MS) : free) - now,
  );
}

function distanceToViewport(element: Element): number {
  const { top, bottom } = element.getBoundingClientRect();
  return Math.max(0, top - globalThis.innerHeight, -bottom);
}

/** Changes with everything but the card itself that its analysis depends on. */
export function analysisReadKey(
  window: TimeWindow,
  filterKey: string,
  comparison: DashboardComparisonQuery | null | undefined,
): string {
  return JSON.stringify([
    window.from,
    window.to,
    window.timeZone,
    filterKey,
    comparison && [
      comparison.window.from,
      comparison.window.to,
      comparison.window.timeZone,
      filterQueryKey(comparison.filters),
    ],
  ]);
}

const NO_CARDS: ReadonlySet<string> = new Set();

/**
 * Lets the cards of a grid read their analyses in groups. Once a card comes
 * near the viewport, its whole group reads together, so the server can answer
 * it with one scan even where the cards arrive one by one. Groups take turns,
 * the closest one first. When the last seconds were busy, groups that are not
 * on the screen yet wait until the database has room again.
 */
export function useCardReadGroups({
  ids,
  readKey,
  queryKey,
  mergeable,
}: {
  /** The cards in the order of the children of the grid. */
  readonly ids: readonly string[];
  /** See `analysisReadKey`; `null` while no card may start to read. */
  readonly readKey: string | null;
  /** The common start of the query keys of all cards. */
  readonly queryKey: QueryKey;
  readonly mergeable: boolean;
}) {
  const queryClient = useQueryClient();
  const [grid, setGrid] = useState<HTMLElement | null>(null);
  const [active, setActive] = useState({ readKey, ids: NO_CARDS });
  // Other periods and filters start over with the cards that are near then.
  if (active.readKey !== readKey) setActive({ readKey, ids: NO_CARDS });

  const near = useRef(new Map<string, Element>());
  const movedAt = useRef(0);
  const turn = useRef<{ startedAt: number; reading: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const schedule = useRef<() => void>(() => undefined);

  useEffect(() => {
    const startNext = () => {
      clearTimeout(timer.current);
      if (
        readKey === null ||
        active.readKey !== readKey ||
        turn.current !== null
      )
        return;
      const waiting = [...near.current].filter(([id]) => !active.ids.has(id));
      if (waiting.length === 0) return;
      let closest = ids.length;
      let distance = Infinity;
      for (const [id, element] of waiting) {
        const index = ids.indexOf(id);
        const candidate = distanceToViewport(element);
        if (
          index >= 0 &&
          (candidate < distance || (candidate === distance && index < closest))
        ) {
          closest = index;
          distance = candidate;
        }
      }
      if (closest === ids.length) return;
      const now = Date.now();
      const wait = Math.max(
        movedAt.current + SCROLL_REST_MS - now,
        pauseBeforeRead(now, distance === 0),
      );
      if (wait > 0) {
        // The observer does not tell when a card that is near gets visible.
        timer.current = setTimeout(startNext, Math.min(wait, RECHECK_MS));
        return;
      }
      const size = mergeable ? MERGED_GROUP_SIZE : SEPARATE_GROUP_SIZE;
      const first = closest - (closest % size);
      turn.current = { startedAt: now, reading: false };
      setActive({
        readKey,
        ids: new Set([...active.ids, ...ids.slice(first, first + size)]),
      });
    };
    schedule.current = startNext;
    startNext();
  });
  useEffect(() => () => clearTimeout(timer.current), []);

  // The cards have started to read when this runs, unless their results are
  // still fresh. The next group starts after the last one has finished.
  const [root, operation, siteId] = queryKey;
  useEffect(() => {
    if (turn.current === null) return;
    const filter = { queryKey: [root, operation, siteId] };
    const check = () => {
      if (turn.current === null) return;
      if (queryClient.isFetching(filter) > 0) {
        turn.current.reading = true;
        return;
      }
      if (turn.current.reading) recordRead(turn.current.startedAt, Date.now());
      turn.current = null;
      schedule.current();
    };
    const unsubscribe = queryClient.getQueryCache().subscribe(check);
    check();
    return unsubscribe;
  }, [active, operation, queryClient, root, siteId]);

  const order = ids.join("\n");
  useEffect(() => {
    if (!grid) return;
    const cards = new Map<Element, string>();
    for (const [index, id] of order.split("\n").entries()) {
      const element = grid.children[index];
      if (id && element) cards.set(element, id);
    }
    const nearby = near.current;
    nearby.clear();
    if (typeof IntersectionObserver === "undefined") {
      for (const [element, id] of cards) nearby.set(id, element);
      schedule.current();
      return;
    }
    let first = true;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          const id = cards.get(target);
          if (id === undefined) continue;
          if (isIntersecting) nearby.set(id, target);
          else nearby.delete(id);
        }
        // The first report describes the page as it opened.
        if (!first) movedAt.current = Date.now();
        first = false;
        schedule.current();
      },
      { rootMargin: NEAR_VIEWPORT_MARGIN },
    );
    for (const element of cards.keys()) observer.observe(element);
    return () => observer.disconnect();
  }, [grid, order]);

  return {
    gridRef: setGrid,
    isActive: (id: string) =>
      readKey !== null && active.readKey === readKey && active.ids.has(id),
  };
}

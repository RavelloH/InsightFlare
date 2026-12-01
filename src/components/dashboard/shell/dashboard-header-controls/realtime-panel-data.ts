import { createPresenceScanner } from "@/lib/realtime/presence";
import type {
  RealtimeEvent,
  RealtimeEventCollection,
} from "@/lib/realtime/types";
import { resolveRealtimeEventKind } from "@/lib/realtime/types";

type PanelEvents = RealtimeEventCollection | readonly RealtimeEvent[];

export interface LiveSessionRow {
  key: string;
  /** Newest activity that made the visitor count as online. */
  latest: RealtimeEvent;
  /** Newest retained pageview of the session, if any. */
  current: RealtimeEvent | null;
  /** Oldest retained pageview of the session, if any. */
  entry: RealtimeEvent | null;
  views: number;
  customEvents: number;
}

export interface ActivePageRow {
  pathname: string;
  visitors: number;
}

function sessionKey(event: RealtimeEvent): string {
  return event.sessionId || event.visitId;
}

/** Visit newest-first events until the callback asks to stop. */
function scan(events: PanelEvents, visit: (event: RealtimeEvent) => boolean) {
  let done = false;
  const collection = events as RealtimeEventCollection;
  if (collection.forEachBlock) {
    collection.forEachBlock((block) => {
      if (done) return;
      for (const event of block) {
        if (!visit(event)) {
          done = true;
          return;
        }
      }
    });
    return;
  }
  events.forEach((event) => {
    if (!done && !visit(event)) done = true;
  });
}

/**
 * One row per online visitor, using the same presence rule as the header
 * count. Session facts are limited to the locally retained 30-minute window.
 */
export function buildLiveSessionRows(
  events: PanelEvents,
  now: number,
): LiveSessionRow[] {
  const scanner = createPresenceScanner(now);
  scan(events, (event) => scanner.accept(event));
  if (scanner.active.length === 0) return [];

  const rows: LiveSessionRow[] = [];
  const byKey = new Map<string, LiveSessionRow>();
  for (const latest of scanner.active) {
    const key = sessionKey(latest);
    if (byKey.has(key)) continue;
    const row: LiveSessionRow = {
      key,
      latest,
      current: null,
      entry: null,
      views: 0,
      customEvents: 0,
    };
    byKey.set(key, row);
    rows.push(row);
  }

  scan(events, (event) => {
    const row = byKey.get(sessionKey(event));
    if (!row) return true;
    const kind = resolveRealtimeEventKind(event);
    if (kind === "pageview") {
      row.views++;
      row.current ??= event;
      row.entry = event;
    } else if (kind === "custom_event") {
      row.customEvents++;
    }
    return true;
  });
  return rows;
}

/** Pages currently in front of online visitors, most viewed first. */
export function buildActivePages(
  rows: readonly LiveSessionRow[],
  limit: number,
): ActivePageRow[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const pathname = (row.current ?? row.latest).pathname || "/";
    counts.set(pathname, (counts.get(pathname) ?? 0) + 1);
  }
  return Array.from(counts, ([pathname, visitors]) => ({ pathname, visitors }))
    .sort(
      (left, right) =>
        right.visitors - left.visitors ||
        left.pathname.localeCompare(right.pathname),
    )
    .slice(0, limit);
}

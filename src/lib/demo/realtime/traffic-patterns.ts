import { zonedParts } from "@/lib/analytics/time-zone";
import { demoBadRequest } from "@/lib/demo/realtime/envelope";
import { readTrafficPatternsBasis } from "@/lib/traffic-patterns/report";

type Point = { timestampMs: number; views: number; sessions: number };

const HOUR_MS = 3_600_000;
const CHUNK_MS = 1000 * HOUR_MS;
// How far the clocks of demo visitors are from the reporting one.
const VISITOR_SHIFTS = [
  [0, 0.7],
  [1, 0.2],
  [-12, 0.1],
] as const;

/** The hourly demo trend, counted by local hour. */
export function generateDemoTrafficPatterns(
  trend: (params: Record<string, string | number>) => Record<string, unknown>,
  params: Record<string, string | number>,
) {
  const basis = readTrafficPatternsBasis(String(params.basis ?? ""));
  if (!basis) return demoBadRequest("Invalid basis");
  const timeZone = String(params.timeZone || "UTC");
  const points: Point[] = [];
  const to = Number(params.to);
  for (let from = Number(params.from); from < to; from += CHUNK_MS)
    points.push(
      ...(trend({
        ...params,
        from,
        to: Math.min(to, from + CHUNK_MS - 1),
        interval: "hour",
      }).data as Point[]),
    );
  const cells = new Map<number, [number, number]>();
  for (const point of points) {
    const local = zonedParts(point.timestampMs, timeZone);
    const hour = Math.floor(
      Date.UTC(local.year, local.month - 1, local.day, local.hour) / HOUR_MS,
    );
    for (const [shift, share] of basis === "visitor"
      ? VISITOR_SHIFTS
      : ([[0, 1]] as const)) {
      const cell = cells.get(hour + shift) ?? [0, 0];
      cell[0] += point.views * share;
      cell[1] += point.sessions * share;
      cells.set(hour + shift, cell);
    }
  }
  return {
    ok: true,
    data: {
      basis,
      cells: [...cells]
        .sort((a, b) => a[0] - b[0])
        .map(([hour, [views, sessions]]) => [
          hour,
          Math.round(views),
          Math.round(sessions),
        ]),
      unplaced: { views: 0, sessions: 0 },
    },
  };
}

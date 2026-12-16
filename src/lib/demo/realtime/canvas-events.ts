import { fnv1a, mulberry32 } from "@/lib/demo/generators/utils";
import type { DemoVisitFact } from "@/lib/demo/realtime/types";

export const DEMO_CANVAS_EVENT_KEY = "custom:analytics-model-run";
export const DEMO_CANVAS_EVENT_SITE_ID = "demo-site-002";
const EVENT_NAME = "analytics-model-run";
const HOUR_MS = 3_600_000;

export interface DemoCanvasEvent {
  readonly eventId: string;
  readonly eventName: string;
  readonly occurredAt: number;
  readonly source: "browser" | "server";
  readonly properties: Readonly<
    Record<string, number | string | boolean | null>
  >;
  readonly visit?: DemoVisitFact;
}

function makePayload(id: string) {
  const seed = fnv1a(id);
  const random = mulberry32(seed);
  const model = ["astra", "sol", "luna"][seed % 3]!;
  const version = model === "astra" ? "6.3" : model === "sol" ? "6.2" : "6";
  // Duration and usage are paired on the actual same seeded observation.
  const workload = Math.floor(1 + random() * 10);
  const tokens = Math.floor(10 + workload * workload * (10 + random() * 30));
  const durationMs = Math.floor(20 + 0.7 * tokens + random() * 240);
  return {
    model,
    version,
    durationMs,
    tokens,
    successful: seed % 9 !== 0,
    ...(seed % 11 === 0
      ? {}
      : { scoreDelta: seed % 7 === 0 ? null : (seed % 61) - 30 }),
  };
}

export function buildDemoCanvasEvents(
  siteId: string,
  visits: readonly DemoVisitFact[],
  from: number,
  to: number,
): DemoCanvasEvent[] {
  if (siteId !== DEMO_CANVAS_EVENT_SITE_ID) return [];
  const events: DemoCanvasEvent[] = [];
  // Actual independent synthetic server facts: no visit/session/visitor ID and
  // no associated synthetic Visit inserted. Their absolute IDs freeze across
  // reports and paginated queries.
  for (
    let hour = Math.floor(from / HOUR_MS);
    hour < Math.ceil(to / HOUR_MS);
    hour++
  ) {
    const eventId = "p3-server:" + hour;
    const occurredAt = hour * HOUR_MS + (fnv1a(eventId) % HOUR_MS);
    if (occurredAt >= from && occurredAt < to)
      events.push({
        eventId,
        eventName: EVENT_NAME,
        source: "server",
        occurredAt,
        properties: makePayload(eventId),
      });
  }
  for (const visit of visits) {
    const eventId = "p3-browser:" + visit.visitId;
    if (fnv1a(eventId) % 13 !== 0) continue;
    const occurredAt = Math.floor(
      visit.startedAt + Math.min(1000, Math.max(0, visit.durationMs)),
    );
    if (occurredAt >= from && occurredAt < to)
      events.push({
        eventId,
        eventName: EVENT_NAME,
        source: "browser",
        occurredAt,
        properties: makePayload(eventId),
        visit,
      });
  }
  return events;
}

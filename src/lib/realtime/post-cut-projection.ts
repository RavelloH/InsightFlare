import type { RealtimeChannelState, RealtimeEvent } from "./types";

export const POST_CUT_MAX_VISITS = 30_000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_FUTURE_MS = 60_000;

/** A disjoint suffix, not a claim that historical SQL contains every pre-cut visit. */
export function hasPostCutCoverage(
  state: RealtimeChannelState,
  cut: number,
): boolean {
  const c = state.snapshotCoverage;
  return (
    state.status === "connected" &&
    state.snapshotActiveNow !== null &&
    !!c &&
    Number.isSafeInteger(c.fromMs) &&
    Number.isSafeInteger(c.toMs) &&
    c.toMs >= c.fromMs &&
    Number.isSafeInteger(cut) &&
    cut >= c.fromMs &&
    (c.eventsComplete ||
      (c.eventPrefixAfterMs !== undefined && cut > c.eventPrefixAfterMs)) &&
    (!state.retentionCoverage || cut > state.retentionCoverage.afterMs)
  );
}

export interface PostCutProjector<T> {
  accept(event: RealtimeEvent, at: number): boolean;
  read(): T;
  dispose(): void;
}

/** Exact bounded visit dedup for the active report suffix. Uncertain
 * coverage drops the suffix. The projector consumes each fact once. */
export function createPostCutProjection<T>(
  siteId: string,
  cut: number,
  projector: PostCutProjector<T>,
) {
  const seen = new Map<string, number>();
  const future = new Map<string, RealtimeEvent>();
  let bytes = 0,
    valid = true,
    revision = 0;
  const invalidate = () => {
    if (!valid) return;
    valid = false;
    seen.clear();
    future.clear();
    projector.dispose();
  };
  const apply = (event: RealtimeEvent, at: number) => {
    if (!projector.accept(event, at)) {
      invalidate();
      return;
    }
    revision++;
  };
  return {
    isValid: () => valid,
    observe(event: RealtimeEvent, now: number) {
      if (!valid || event.siteId !== siteId || event.eventKind !== "pageview")
        return;
      const at = event.startedAt;
      if (
        typeof at !== "number" ||
        !Number.isSafeInteger(at) ||
        at !== event.eventAt
      ) {
        if (event.eventAt >= cut) invalidate();
        return;
      }
      if (at < cut) return;
      const id = event.visitId;
      if (!id || id.length > 128 || at > now + MAX_FUTURE_MS) {
        invalidate();
        return;
      }
      const previous = seen.get(id);
      if (previous !== undefined) {
        if (previous !== at) invalidate();
        return;
      }
      const cost = 64 + id.length * 2;
      if (
        seen.size >= POST_CUT_MAX_VISITS ||
        bytes + cost > MAX_BYTES ||
        future.size >= 512
      ) {
        invalidate();
        return;
      }
      seen.set(id, at);
      bytes += cost;
      if (at > now) future.set(id, event);
      else apply(event, at);
    },
    advance(now: number) {
      if (!valid) return;
      for (const [id, event] of future) {
        const at = seen.get(id);
        if (at === undefined) {
          invalidate();
          return;
        }
        if (at > now) continue;
        future.delete(id);
        apply(event, at);
        if (!valid) return;
      }
    },
    invalidate,
    read: () => (valid ? { revision, value: projector.read() } : null),
  };
}

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  acquireRealtimeChannel,
  getRealtimeChannelSnapshot,
  type RealtimeActivityUpdate,
  retainRealtimeVisitProjection,
  subscribeRealtimeActivity,
  subscribeRealtimeChannel,
} from "@/lib/realtime/client";
import type { RealtimeChannelState } from "@/lib/realtime/types";

interface UseRealtimeChannelOptions {
  enabled?: boolean;
  visitProjection?: boolean;
  /** Minimum interval between detailed data publications; connection state bypasses it. */
  publishIntervalMs?: number;
}

type RealtimeStateSelector<T> = (state: RealtimeChannelState) => T;
type RealtimeStateEquality<T> = (left: T, right: T) => boolean;

/** A per-consumer snapshot gate, not a debounce of React notifications.
 * Keep getSnapshot stable even when a parent renders during the interval.
 * Only retain one published snapshot; the trailing read uses the latest facts.
 */
function createRealtimeSnapshotView(
  siteId: string | undefined,
  enabled: boolean,
  intervalMs: number,
) {
  const read = () =>
    enabled ? getRealtimeChannelSnapshot(siteId) : getRealtimeChannelSnapshot();
  let published: RealtimeChannelState | undefined;
  let subscribed = false;

  return {
    getSnapshot: () => (subscribed && intervalMs > 0 ? published! : read()),
    subscribe(listener: () => void) {
      if (!enabled || !siteId) return () => {};
      if (intervalMs <= 0) return subscribeRealtimeChannel(siteId, listener);
      subscribed = true;
      published = read();
      let lastPublishedAt = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let disposed = false;
      const cancel = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      };
      const publish = () => {
        cancel();
        if (disposed) return;
        const next = read();
        if (next === published) return;
        published = next;
        lastPublishedAt = Date.now();
        listener();
      };
      const onChange = () => {
        if (disposed) return;
        const next = read();
        if (next === published) return;
        const urgent =
          next.status !== published!.status ||
          next.hasConnected !== published!.hasConnected ||
          next.snapshotCoverage !== published!.snapshotCoverage ||
          next.retentionCoverage?.presenceWindowComplete !==
            published!.retentionCoverage?.presenceWindowComplete ||
          next.retentionCoverage?.recentWindowComplete !==
            published!.retentionCoverage?.recentWindowComplete ||
          (next.snapshotActiveNow === null) !==
            (published!.snapshotActiveNow === null);
        const elapsed = Date.now() - lastPublishedAt;
        if (urgent || elapsed >= intervalMs || elapsed < 0) {
          publish();
        } else if (timer === undefined) {
          timer = setTimeout(publish, intervalMs - elapsed);
        }
      };
      const unsubscribe = subscribeRealtimeChannel(siteId, onChange);
      return () => {
        disposed = true;
        cancel();
        unsubscribe();
        subscribed = false;
        published = undefined;
      };
    },
  };
}

export function useRealtimeChannelSelector<T>(
  siteId: string | undefined,
  selector: RealtimeStateSelector<T>,
  isEqual: RealtimeStateEquality<T> = Object.is,
  options?: UseRealtimeChannelOptions,
): T {
  const enabled = options?.enabled ?? true;
  const visitProjection = options?.visitProjection ?? false;
  const publishIntervalMs = options?.publishIntervalMs ?? 0;
  const view = useMemo(
    () => createRealtimeSnapshotView(siteId, enabled, publishIntervalMs),
    [siteId, enabled, publishIntervalMs],
  );
  const selectedRef = useRef<{
    snapshot: RealtimeChannelState | null;
    hasValue: boolean;
    value: T | undefined;
  }>({ snapshot: null, hasValue: false, value: undefined });
  const selectorRef = useRef(selector);
  const selectorIdentityRef = useRef(selector);
  if (selectorIdentityRef.current !== selector) {
    selectorIdentityRef.current = selector;
    selectedRef.current = {
      snapshot: null,
      hasValue: false,
      value: undefined,
    };
  }
  selectorRef.current = selector;
  const equalityRef = useRef(isEqual);
  equalityRef.current = isEqual;

  const getSelectedSnapshot = useCallback(() => {
    const snapshot = view.getSnapshot();
    const previous = selectedRef.current;
    if (previous.snapshot === snapshot && previous.hasValue) {
      return previous.value as T;
    }

    const next = selectorRef.current(snapshot);
    if (previous.hasValue && equalityRef.current(previous.value as T, next)) {
      selectedRef.current = {
        snapshot,
        hasValue: true,
        value: previous.value,
      };
      return previous.value as T;
    }

    selectedRef.current = { snapshot, hasValue: true, value: next };
    return next;
  }, [view]);

  const selected = useSyncExternalStore(
    view.subscribe,
    getSelectedSnapshot,
    getSelectedSnapshot,
  );

  useEffect(() => {
    if (!enabled || !siteId) return;
    const releaseProjection = visitProjection
      ? retainRealtimeVisitProjection(siteId)
      : undefined;
    const releaseChannel = acquireRealtimeChannel(siteId);
    return () => {
      releaseProjection?.();
      releaseChannel();
    };
  }, [enabled, siteId, visitProjection]);

  return selected;
}

export type ListActivityKind = "visitor" | "session" | "event";
const MAX_ACTIVITY_ENTITIES = 512;

export class RealtimeListActivity {
  private readonly seen = new Map<string, number>();
  private readonly pending = new Map<string, number>();
  private unknown = false;
  private unknownRevision = 0;
  private markUnknown() {
    this.unknown = true;
    this.unknownRevision++;
  }

  constructor(
    private readonly kind: ListActivityKind,
    private from: number,
    private readonly capacity = MAX_ACTIVITY_ENTITIES,
  ) {}

  update(update: RealtimeActivityUpdate) {
    if (update.type === "gap") {
      this.markUnknown();
      return;
    }
    for (const event of update.events) {
      // Custom events have their own persisted identity. Do not confuse an
      // event named "visit" with a pageview, or count presence/identify facts.
      const expected = this.kind === "event" ? "custom_event" : "pageview";
      if (event.eventKind !== expected || event.eventAt < this.from) continue;
      const id =
        this.kind === "event"
          ? event.eventId
          : this.kind === "visitor"
            ? event.visitorId
            : event.sessionId;
      if (!id || !Number.isSafeInteger(event.eventAt)) {
        if (this.kind === "event") this.markUnknown();
        continue;
      }
      const previous = this.seen.get(id);
      if (
        this.kind === "event" &&
        previous !== undefined &&
        previous !== event.eventAt
      ) {
        this.markUnknown();
        continue;
      }
      if (previous !== undefined && previous >= event.eventAt) continue;
      if (previous === undefined && this.seen.size >= this.capacity) {
        this.markUnknown();
        continue;
      }
      this.seen.set(id, event.eventAt);
      this.pending.set(id, event.eventAt);
    }
  }

  acknowledge(covered: ReadonlyMap<string, number>, from: number, to: number) {
    this.from = from;
    for (const [id, at] of this.pending) {
      if (at < from || (at <= to && (covered.get(id) ?? -Infinity) >= at)) {
        this.pending.delete(id);
      }
    }
  }

  /** A user-requested refresh acknowledges the notice, not proof that each
   * entity has already been flushed to D1 or belongs to the first page.
   * Only dismiss activity captured at request start and keep later arrivals. */
  captureRefresh() {
    const captured = new Map(this.pending),
      unknownRevision = this.unknownRevision;
    return (from: number, to: number) => {
      this.from = from;
      for (const [id, at] of this.pending) {
        if (at < from || (at < to && captured.get(id) === at))
          this.pending.delete(id);
      }
      if (this.unknownRevision === unknownRevision) this.unknown = false;
      // Recover capacity only after successful explicit refresh. Keep
      // deduplication normally; when full, release acknowledged entries.
      if (this.seen.size >= this.capacity) {
        for (const id of this.seen.keys())
          if (!this.pending.has(id)) this.seen.delete(id);
      }
    };
  }
  get state() {
    return { count: this.pending.size, unknown: this.unknown };
  }
}

export function useRealtimeListActivity(
  siteId: string,
  kind: ListActivityKind,
  generation: string,
  from: number,
  enabled: boolean,
) {
  const current = useRef<{
    generation: string;
    activity: RealtimeListActivity;
  } | null>(null);
  const [notice, setNotice] = useState({
    generation: "",
    count: 0,
    unknown: false,
  });
  const publish = useCallback(() => {
    const value = current.current;
    if (!value) return;
    const next = { generation: value.generation, ...value.activity.state };
    setNotice((previous) =>
      previous.generation === next.generation &&
      previous.count === next.count &&
      previous.unknown === next.unknown
        ? previous
        : next,
    );
  }, []);
  useEffect(() => {
    if (!enabled || !siteId) {
      current.current = null;
      return;
    }
    const value = {
      generation,
      activity: new RealtimeListActivity(kind, from),
    };
    current.current = value;
    publish();
    const unsubscribe = subscribeRealtimeActivity(siteId, (update) => {
      if (current.current !== value) return;
      value.activity.update(update);
      publish();
    });
    return () => {
      unsubscribe();
      if (current.current === value) current.current = null;
    };
  }, [siteId, kind, generation, from, enabled, publish]);

  const acknowledge = useCallback(
    (covered: ReadonlyMap<string, number>, from: number, to: number) => {
      if (current.current?.generation !== generation) return;
      current.current.activity.acknowledge(covered, from, to);
      publish();
    },
    [generation, publish],
  );

  const beginRefresh = useCallback(() => {
    const value = current.current;
    if (!value || value.generation !== generation) return undefined;
    const complete = value.activity.captureRefresh();
    return (from: number, to: number) => {
      if (current.current !== value) return;
      complete(from, to);
      publish();
    };
  }, [generation, publish]);
  return {
    count: enabled && notice.generation === generation ? notice.count : 0,
    unknown: enabled && notice.generation === generation && notice.unknown,
    acknowledge,
    beginRefresh,
  };
}

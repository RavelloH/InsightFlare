import {
  CANVAS_CARD_BATCH_LIMIT,
  type CanvasCardBatchItem,
  type CanvasCardSelection,
} from "@/lib/custom-dashboards/contract/canvas-http";
import { canonicalCanvasQueryKey } from "@/lib/custom-dashboards/query/canvas-query-scheduler";

import { DashboardRequestError } from "./api";

type Subscribe<T> = {
  readonly cardId: string;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
};

type ReadWave<T> = {
  readonly selection: CanvasCardSelection;
  readonly subscribers: Set<Subscribe<T>>;
  readonly abort: AbortController;
  sent: boolean;
};

type ReadBatch<T> = (
  ids: readonly [string, ...string[]],
  selection: CanvasCardSelection,
  signal: AbortSignal,
  /** Called as each item arrives, before the whole wave resolves. */
  onItem: (item: CanvasCardBatchItem<T>) => void,
) => Promise<readonly CanvasCardBatchItem<T>[]>;

function cancelled() {
  return new DOMException("Canvas subscription cancelled", "AbortError");
}

function deliver<T>(
  subscriber: Subscribe<T>,
  item: CanvasCardBatchItem<T> | undefined,
) {
  if (!item || "error" in item)
    subscriber.reject(
      new DashboardRequestError(
        item?.error.status ?? 502,
        item?.error.code ?? "request_failed",
      ),
    );
  else subscriber.resolve(item.data);
}

/** Coalesces one dashboard host's visible saved-card subscriptions, not data.
 * Authorization and canonical fact identities are both computed by the server.
 * Drafts, dashboard revisions, selections and other hosts never share a wave.
 * Every collected wave is sent at once; the caller's `execute` bounds how many
 * run together (the browser-wide card read scheduler). */
export function createCanvasCardBatcher<T>(
  execute: ReadBatch<T>,
  collectMs = 16,
) {
  const pending = new Map<string, ReadWave<T>[]>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function queueFlush() {
    if (timer === undefined && pending.size > 0)
      timer = setTimeout(() => {
        timer = undefined;
        flush();
      }, collectMs);
  }

  function discard(key: string, target: ReadWave<T>) {
    const remaining = pending.get(key)?.filter((wave) => wave !== target);
    if (remaining?.length) pending.set(key, remaining);
    else pending.delete(key);
  }

  function flush() {
    // Insertion order keeps waves in the order their cards asked (screen order).
    const waves = [...pending.values()].flat();
    pending.clear();
    for (const wave of waves) void send(wave);
  }

  async function send(wave: ReadWave<T>) {
    const [first, ...rest] = [
      ...new Set([...wave.subscribers].map(({ cardId }) => cardId)),
    ];
    if (!first) return;
    wave.sent = true;
    try {
      // Settled subscribers leave the wave, so each one settles exactly once:
      // early from its own item, or from the full list once the wave ends.
      const cards = await execute(
        [first, ...rest],
        wave.selection,
        wave.abort.signal,
        (item) => {
          for (const subscriber of [...wave.subscribers])
            if (subscriber.cardId === item.cardId) deliver(subscriber, item);
        },
      );
      const byId = new Map(cards.map((item) => [item.cardId, item]));
      for (const subscriber of [...wave.subscribers])
        deliver(subscriber, byId.get(subscriber.cardId));
    } catch (error) {
      for (const subscriber of [...wave.subscribers]) subscriber.reject(error);
    }
  }

  return (
    cardId: string,
    selection: CanvasCardSelection,
    signal: AbortSignal,
  ) => {
    if (signal.aborted) return Promise.reject<T>(cancelled());
    const key = canonicalCanvasQueryKey(selection);
    const waves = pending.get(key) ?? [];
    let wave = waves.at(-1);
    if (
      !wave ||
      (!Array.from(wave.subscribers).some((item) => item.cardId === cardId) &&
        new Set(Array.from(wave.subscribers, (item) => item.cardId)).size >=
          CANVAS_CARD_BATCH_LIMIT)
    ) {
      wave = {
        selection,
        abort: new AbortController(),
        subscribers: new Set(),
        sent: false,
      };
      waves.push(wave);
      pending.set(key, waves);
    }
    const group = wave;
    return new Promise<T>((resolve, reject) => {
      const settle = () => {
        group.subscribers.delete(subscriber);
        signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        subscriber.reject(cancelled());
        if (group.subscribers.size === 0) {
          if (group.sent) group.abort.abort();
          else discard(key, group);
        }
      };
      const subscriber: Subscribe<T> = {
        cardId,
        resolve: (value) => {
          settle();
          resolve(value);
        },
        reject: (reason) => {
          settle();
          reject(reason);
        },
      };
      group.subscribers.add(subscriber);
      signal.addEventListener("abort", onAbort, { once: true });
      queueFlush();
    });
  };
}

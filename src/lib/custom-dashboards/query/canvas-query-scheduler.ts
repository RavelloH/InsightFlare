/**
 * This scheduler belongs to a single authorized canvas read. Its map is not a
 * persistent analytics cache; do not reuse it across request lifetimes.
 */
export const CANVAS_EXECUTION_CONCURRENCY = 4;
/** The cards of a batch ask for their data at almost the same moment. */
const MERGE_COLLECT_MS = 5;

export function canonicalCanvasQueryKey(value: unknown): string {
  function encode(item: unknown): unknown {
    if (item === undefined) return ["undefined"];
    if (item === null) return ["null"];
    if (Array.isArray(item)) return ["array", item.map(encode)];
    if (typeof item === "object") {
      const prototype: unknown = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null)
        throw new Error("invalid_canvas_query_identity");
      return [
        "object",
        Object.entries(item)
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(([key, child]) => [key, encode(child)]),
      ];
    }
    if (typeof item === "string" || typeof item === "boolean")
      return [typeof item, item];
    if (typeof item === "number" && Number.isFinite(item))
      return ["number", Object.is(item, -0) ? "-0" : item];
    throw new Error("invalid_canvas_query_identity");
  }
  return JSON.stringify(encode(value));
}

function abortError() {
  return new DOMException("Canvas request cancelled", "AbortError");
}

type Listener = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};
interface Task {
  readonly key: string;
  readonly abort: AbortController;
  readonly run: (signal: AbortSignal) => Promise<unknown>;
  readonly listeners: Set<Listener>;
}

/** How reads with the same key run, so that they can share a scan. Each read
 * settles by itself, and never rejects. */
export interface CanvasReadMerge {
  readonly key: string;
  readonly run: (reads: readonly (() => Promise<void>)[]) => Promise<unknown>;
}
interface TaskGroup {
  readonly tasks: Task[];
  readonly merge?: CanvasReadMerge;
}

export interface CanvasRequestScheduler {
  request<T>(
    trustedPartition: readonly unknown[],
    canonicalOperation: readonly unknown[],
    execute: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    /** Must follow from the operation: an identical request joins the first. */
    merge?: CanvasReadMerge,
  ): Promise<T>;
}

export function createCanvasRequestScheduler(
  options: {
    readonly retainSettled?: boolean;
    readonly onExecute?: () => void;
  } = {},
): CanvasRequestScheduler {
  let active = 0;
  const queued: TaskGroup[] = [];
  /** Merged reads that have not started, which more reads can still join. */
  const open = new Map<string, TaskGroup>();
  const tasks = new Map<string, Task>();
  type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };
  // A bounded batch owns this table. Retaining settled operations prevents a
  // later query on one card re-executing a fact already used by another card.
  const settled = new Map<string, Outcome>();

  async function execute(task: Task): Promise<void> {
    let outcome: Outcome;
    try {
      task.abort.signal.throwIfAborted();
      options.onExecute?.();
      outcome = { ok: true, value: await task.run(task.abort.signal) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    if (tasks.get(task.key) === task) {
      if (options.retainSettled) settled.set(task.key, outcome);
      tasks.delete(task.key);
    }
    for (const listener of task.listeners)
      if (outcome.ok) listener.resolve(outcome.value);
      else listener.reject(outcome.error);
    task.listeners.clear();
  }

  function pump() {
    while (active < CANVAS_EXECUTION_CONCURRENCY && queued.length) {
      const group = queued.shift()!;
      const { tasks, merge } = group;
      if (merge) open.delete(merge.key);
      const reads = tasks
        .filter(({ abort }) => !abort.signal.aborted)
        .map((task) => () => execute(task));
      if (!reads.length) continue;
      active++;
      void Promise.resolve()
        .then(() => (merge ? merge.run(reads) : reads[0]!()))
        .finally(() => {
          active--;
          pump();
        });
    }
  }

  function enqueue(task: Task, merge?: CanvasReadMerge) {
    if (!merge) {
      queued.push({ tasks: [task] });
      pump();
      return;
    }
    const existing = open.get(merge.key);
    if (existing) {
      existing.tasks.push(task);
      return;
    }
    const group: TaskGroup = { tasks: [task], merge };
    open.set(merge.key, group);
    setTimeout(() => {
      queued.push(group);
      pump();
    }, MERGE_COLLECT_MS);
  }

  return {
    request<T>(
      trustedPartition: readonly unknown[],
      canonicalOperation: readonly unknown[],
      execute: (signal: AbortSignal) => Promise<T>,
      signal?: AbortSignal,
      merge?: CanvasReadMerge,
    ): Promise<T> {
      if (signal?.aborted) return Promise.reject(abortError());
      if (!trustedPartition.length)
        return Promise.reject(new Error("invalid_canvas_query_authority"));
      const key = canonicalCanvasQueryKey([
        trustedPartition,
        canonicalOperation,
      ]);
      const outcome = settled.get(key);
      if (outcome)
        return outcome.ok
          ? Promise.resolve(outcome.value as T)
          : Promise.reject(outcome.error);
      let pending = tasks.get(key);
      let added = false;
      if (!pending) {
        pending = {
          key,
          run: execute,
          abort: new AbortController(),
          listeners: new Set(),
        };
        tasks.set(key, pending);
        added = true;
      }
      const task = pending;
      const subscription = new Promise<T>((resolve, reject) => {
        function settled() {
          task.listeners.delete(listener);
          signal?.removeEventListener("abort", onAbort);
        }
        function onAbort() {
          settled();
          reject(abortError());
          if (task.listeners.size) return;
          task.abort.abort();
          if (tasks.get(key) === task) tasks.delete(key);
        }
        const listener: Listener = {
          resolve(value) {
            settled();
            resolve(value as T);
          },
          reject(error) {
            settled();
            reject(error);
          },
        };
        task.listeners.add(listener);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      if (added) enqueue(task, merge);
      return subscription;
    },
  };
}

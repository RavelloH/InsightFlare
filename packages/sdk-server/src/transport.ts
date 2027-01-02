import type { InsightFlareServerOptions } from "./index";

export interface QueuedItem {
  id: string;
  json: string;
  bytes: number;
}

export type PreparedItem = QueuedItem | { id: string; error: string };
export type Rejection = { id: string; code: string };
type DeliveryReport = { code: string; ids: string[]; status?: number };
type DeliveryProtocol = {
  collection: "events" | "requests";
  maxItems: number;
  maxBytes: number;
  confirm(status: number, reply: unknown, ids: string[]): Rejection[] | null;
  report(error: DeliveryReport): unknown;
};

const MAX_RETRY_DELAY_MS = 30_000;
const MAX_TIMER_MS = 2_147_483_647;

export function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function requireInteger(name: string, value: number, min: number, max: number) {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new TypeError(`${name} must be an integer from ${min} to ${max}`);
}

export function createDeliveryQueue(
  options: InsightFlareServerOptions,
  protocol: DeliveryProtocol,
) {
  const {
    siteId,
    apiKey,
    flushAt = 20,
    flushIntervalMs = 5000,
    maxQueueSize = 1000,
    maxRetries = 3,
    timeoutMs = 10_000,
    shutdownTimeoutMs = 10_000,
  } = options;
  const url = new URL(
    "/api/v1/" + (protocol.collection === "events" ? "events" : "ai-requests"),
    options.host,
  );
  if (!/^https?:$/.test(url.protocol) || !siteId || !apiKey)
    throw new TypeError("Invalid InsightFlare server configuration");
  requireInteger("flushAt", flushAt, 1, Number.MAX_SAFE_INTEGER);
  requireInteger("flushIntervalMs", flushIntervalMs, 0, MAX_TIMER_MS);
  requireInteger("maxQueueSize", maxQueueSize, 1, Number.MAX_SAFE_INTEGER);
  requireInteger("maxRetries", maxRetries, 0, 100);
  requireInteger("timeoutMs", timeoutMs, 1, MAX_TIMER_MS);
  requireInteger("shutdownTimeoutMs", shutdownTimeoutMs, 1, MAX_TIMER_MS);
  const insecureAiTarget =
    protocol.collection === "requests" &&
    url.protocol === "http:" &&
    !options.allowInsecureAiHttp &&
    url.hostname !== "localhost" &&
    url.hostname !== "[::1]" &&
    !/^127\.\d+\.\d+\.\d+$/u.test(url.hostname);
  const send = options.fetch ?? fetch;
  const prefix = `{"siteId":${JSON.stringify(siteId)},"${protocol.collection}":[`;
  const overhead = new TextEncoder().encode(prefix).byteLength + 1;

  const queue: QueuedItem[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let draining: Promise<void> | undefined;
  let closed = false;
  // Batches with an undelivered event, and how many of them a caller has seen.
  let failures = 0;
  let observedFailures = 0;
  // Events ever queued and ever finished, to tell what a flush() waits for.
  let enqueued = 0;
  let settled = 0;
  const waiters: { target: number; done: () => void }[] = [];
  const stop = new AbortController();

  function report(error: DeliveryReport) {
    try {
      // An async handler can fail later, which the catch below cannot see.
      void Promise.resolve(protocol.report(error)).catch(() => {});
    } catch {
      // A failing error handler must not stop delivery.
    }
  }

  function takeBatch(): QueuedItem[] {
    let bytes = overhead;
    let count = 0;
    while (count < queue.length && count < protocol.maxItems) {
      bytes += queue[count].bytes + 1;
      if (count > 0 && bytes > protocol.maxBytes) break;
      count++;
    }
    return queue.splice(0, count);
  }

  function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(wait);
        stop.signal.removeEventListener("abort", end);
        resolve();
      };
      const wait = setTimeout(end, ms);
      stop.signal.addEventListener("abort", end);
    });
  }

  async function deliver(batch: QueuedItem[]): Promise<boolean> {
    const body = `${prefix}${batch.map((event) => event.json).join(",")}]}`;
    const ids = batch.map((event) => event.id);
    for (let attempt = 0; ; attempt++) {
      let response: Response | undefined;
      let reply: unknown;
      if (stop.signal.aborted) {
        report({ code: "shutdown_timeout", ids });
        return false;
      }
      const request = new AbortController();
      const cancel = () => request.abort();
      const limit = setTimeout(cancel, timeoutMs);
      stop.signal.addEventListener("abort", cancel);
      try {
        response = await send(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
          },
          body,
          signal: request.signal,
          ...(protocol.collection === "requests" ? { redirect: "error" } : {}),
        });
        reply = await response.json();
      } catch {
        // A missing or unreadable reply is retried below; ids make it safe.
      } finally {
        clearTimeout(limit);
        stop.signal.removeEventListener("abort", cancel);
      }
      const status = response?.status;
      if (
        status === 413 &&
        protocol.collection === "requests" &&
        batch.length > 1 &&
        !stop.signal.aborted
      ) {
        const mid = Math.floor(batch.length / 2);
        const first = await deliver(batch.slice(0, mid));
        const second = await deliver(batch.slice(mid));
        return first && second;
      }
      const rejected =
        status === undefined ? null : protocol.confirm(status, reply, ids);
      if (rejected) {
        for (const { id, code } of rejected)
          report({ code, ids: [id], status });
        return rejected.length === 0;
      }
      if (stop.signal.aborted) continue;
      const retryable =
        status === undefined ||
        status < 400 ||
        status === 408 ||
        status === 429 ||
        status >= 500;
      if (!retryable || attempt >= maxRetries) {
        const code = field(field(reply, "error"), "code");
        report({
          code: typeof code === "string" ? code : "send_failed",
          ids,
          ...(status === undefined ? {} : { status }),
        });
        return false;
      }
      const header = response?.headers.get("retry-after");
      const seconds =
        header !== null && header !== undefined ? Number(header) : NaN;
      const retryAfter =
        Number.isFinite(seconds) && seconds >= 0
          ? seconds * 1000
          : header
            ? Date.parse(header) - Date.now()
            : NaN;
      await pause(
        Math.min(
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter
            : 500 * 2 ** attempt,
          MAX_RETRY_DELAY_MS,
        ),
      );
    }
  }

  async function drain(): Promise<void> {
    try {
      while (queue.length) {
        const batch = takeBatch();
        try {
          if (!(await deliver(batch))) failures++;
        } catch {
          failures++;
          report({
            code: "send_failed",
            ids: batch.map((event) => event.id),
          });
        }
        settled += batch.length;
        while (waiters.length && waiters[0].target <= settled)
          waiters.shift()!.done();
      }
    } finally {
      // Cleared in the same tick as the last queue check, so nothing is stranded.
      draining = undefined;
    }
  }

  function sendQueued(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (draining) return draining;
    if (!queue.length) return Promise.resolve();
    draining = drain();
    return draining;
  }

  function flush(): Promise<boolean> {
    // Read before waiting, so that concurrent callers get the same answer.
    const observed = observedFailures;
    const target = enqueued;
    void sendQueued();
    return new Promise((resolve) => {
      const done = () => {
        observedFailures = failures;
        resolve(failures === observed);
      };
      if (settled >= target) done();
      else waiters.push({ target, done });
    });
  }

  function enqueue(prepared: PreparedItem): boolean {
    const refuse = (code: string) => {
      report({ code, ids: [prepared.id] });
      return false;
    };
    if (closed) return refuse("closed");
    if (insecureAiTarget) return refuse("insecure_transport");
    if ("error" in prepared) return refuse(prepared.error);
    if (
      protocol.collection === "requests" &&
      overhead + prepared.bytes + 1 > protocol.maxBytes
    )
      return refuse("payload_too_large");
    const queued =
      protocol.collection === "requests" ? enqueued - settled : queue.length;
    if (queued >= maxQueueSize) return refuse("queue_full");
    queue.push(prepared);
    enqueued++;
    if (queue.length >= flushAt) void sendQueued();
    else timer ??= setTimeout(() => void sendQueued(), flushIntervalMs);
    return true;
  }

  return {
    enqueue,
    flush,
    async shutdown() {
      closed = true;
      const deadline = setTimeout(() => stop.abort(), shutdownTimeoutMs);
      try {
        return await flush();
      } finally {
        clearTimeout(deadline);
      }
    },
  };
}

import {
  errorLogData,
  type InvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env, IngestTracePayload } from "@/lib/edge/types";

const RETRY_DELAYS_MS = [500, 2_000] as const;
/**
 * No attempt starts later than this after the first failure of a request. The
 * platform cancels background work 30 seconds after the response, and a lost
 * connection to the Durable Object can take 15 seconds to be reported.
 */
const MAX_TOTAL_WAIT_MS = 6_000;

export type CollectRetry = <T>(attempt: () => Promise<T>) => Promise<T>;

/** Repeats what failed while one request was collected. All records of the
 * request share the time, so a long outage does not add up over a batch. */
export function createCollectRetry(): CollectRetry {
  let deadline: number | undefined;
  return async (attempt) => {
    for (let failures = 0; ; failures += 1) {
      try {
        return await attempt();
      } catch (error) {
        deadline ??= Date.now() + MAX_TOTAL_WAIT_MS;
        // Without the random part, refused requests would all return together.
        const wait =
          (RETRY_DELAYS_MS[failures] ?? Infinity) * (0.75 + Math.random() / 2);
        if (Date.now() + wait > deadline || isOverloaded(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  };
}

/** Cloudflare asks not to repeat these: it would prolong the overload. */
function isOverloaded(error: unknown): boolean {
  return (error as { overloaded?: unknown } | null)?.overloaded === true;
}

/**
 * Hands one accepted record to the site's Ingest Durable Object and never
 * rejects. The platform repeats a call that did not reach the object; this
 * repeats one whose connection broke or that failed there. It may have been
 * stored already, so the record must carry the ID the object knows it by.
 */
export async function deliverToIngest(
  env: Env,
  siteId: string,
  path: "/ingest" | "/events",
  record: unknown,
  source: IngestTracePayload["source"],
  retry: CollectRetry,
  logger?: InvocationLogger,
): Promise<void> {
  const body = JSON.stringify(record);
  try {
    // A stub can stay broken after an error, so each attempt gets its own.
    const response = await retry(async () =>
      env.INGEST_DO.get(env.INGEST_DO.idFromName(siteId)).fetch(
        `https://ingest.internal${path}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        },
      ),
    );
    if (response.ok) return;
    // A deleted site answers 410; its records are not wanted.
    logger?.[response.status === 410 ? "warn" : "error"](
      `${source}.downstream_unavailable`,
      { status: response.status },
    );
  } catch (error) {
    logger?.error(`${source}.downstream_unavailable`, errorLogData(error));
  }
}

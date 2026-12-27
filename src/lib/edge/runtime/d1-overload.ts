import {
  createDatabaseClient,
  createDatabaseRuntime,
  type DatabaseClient,
  type DatabaseRuntime,
  type DatabaseStatement,
} from "@/lib/db";
import {
  currentInvocationLogger,
  type D1OverloadTelemetryResolution,
  runWithD1OverloadTelemetry,
} from "@/lib/edge/observability/logger";

/** D1 refuses queries for a few seconds after it used too much CPU or memory
 * within ten seconds. The waits cover such a phase, but not a longer outage. */
const RETRY_DELAYS_MS = [500, 1_500, 3_000] as const;
const MAX_TOTAL_WAIT_MS = 6_000;

/** All reads of one invocation share the time from its first refusal. */
const deadlines = new WeakMap<object, number>();

export function isD1Overload(error: unknown): boolean {
  for (let depth = 0; error instanceof Error && depth < 4; depth += 1) {
    if (/\bD1 DB is overloaded\b/i.test(error.message)) return true;
    error = error.cause;
  }
  return false;
}

/**
 * Repeats a small read that D1 refused because it is overloaded. Any other
 * error is thrown at once. Reports must not use this: they are what overloads
 * D1, and a repetition would prolong the phase for everything else.
 */
export async function retryD1Overload<T>(read: () => Promise<T>): Promise<T> {
  const invocation = currentInvocationLogger();
  let deadline: number | undefined;
  for (let attempt = 0; ; attempt += 1) {
    const activeDeadline =
      deadline ?? (invocation && deadlines.get(invocation));
    const canRetry =
      attempt < RETRY_DELAYS_MS.length &&
      (activeDeadline === undefined || activeDeadline > Date.now());
    const pendingOverloads: Array<
      (outcome: D1OverloadTelemetryResolution) => void
    > = [];
    const resolvePending = (outcome: D1OverloadTelemetryResolution) => {
      while (pendingOverloads.length > 0) {
        pendingOverloads.shift()!(outcome);
      }
    };
    try {
      const result = await runWithD1OverloadTelemetry(
        canRetry
          ? {
              mode: "retry",
              onRetryableOverload: (resolve) => {
                pendingOverloads.push(resolve);
              },
            }
          : "normal",
        read,
      );
      resolvePending("failed");
      return result;
    } catch (error) {
      if (attempt >= RETRY_DELAYS_MS.length || !isD1Overload(error)) {
        resolvePending("failed");
        throw error;
      }
      // Read it only now: a parallel read may have been refused first.
      deadline ??=
        (invocation && deadlines.get(invocation)) ??
        Date.now() + MAX_TOTAL_WAIT_MS;
      if (invocation) deadlines.set(invocation, deadline);
      // Without the random part, refused requests would all return together.
      const delay = RETRY_DELAYS_MS[attempt]! * (0.75 + Math.random() / 2);
      const wait = Math.min(delay, deadline - Date.now());
      if (wait <= 0) {
        resolvePending("failed");
        throw error;
      }
      resolvePending("retried");
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** Repeats the refused reads of a runtime. Writes are sent once. Do not send a
 * write that returns rows through all() or first(). */
export function repeatRefusedReads(runtime: DatabaseRuntime): DatabaseRuntime {
  return {
    ...runtime,
    all<Row extends object>(statement: DatabaseStatement) {
      return retryD1Overload(() => runtime.all<Row>(statement));
    },
    first<Row>(statement: DatabaseStatement, columnName?: string) {
      return retryD1Overload(() => runtime.first<Row>(statement, columnName));
    },
  };
}

/** A client for access checks and the start of a page. It repeats refused
 * reads. Writes are sent once, as with the ordinary client. */
export function createAccessDatabaseClient(
  database: D1Database,
): DatabaseClient {
  return createDatabaseClient(
    repeatRefusedReads(createDatabaseRuntime(database)),
  );
}

/** Waits for the "last used" time of a credential. If D1 refuses it because of
 * overload, the accepted request goes on and a later one writes the time. */
export async function writeLastUsed(
  write: () => Promise<unknown>,
): Promise<void> {
  try {
    await runWithD1OverloadTelemetry("ignore", write);
  } catch (error) {
    if (!isD1Overload(error)) throw error;
  }
}

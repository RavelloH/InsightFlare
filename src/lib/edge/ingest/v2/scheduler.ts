import type { WalStorage } from "./wal";

export interface LogDeadlines {
  lifecycleAt?: number | null;
  d1At?: number | null;
  dependencyAt?: number | null;
  checkpointAt?: number | null;
  gcAt?: number | null;
}

export interface D1RetryState {
  failures: number;
  retryAt: number;
  lastError?: string;
}

export function readD1RetryState(storage: WalStorage): D1RetryState | null {
  const row = storage.sql.exec("SELECT v FROM meta WHERE k = 2").toArray()[0];
  if (!row) return null;
  return parseD1RetryState(String(row.v));
}

function parseD1RetryState(raw: string): D1RetryState {
  const retry = JSON.parse(raw) as D1RetryState;
  if (
    !retry ||
    typeof retry !== "object" ||
    !Number.isSafeInteger(retry.failures) ||
    retry.failures < 1 ||
    !Number.isSafeInteger(retry.retryAt) ||
    retry.retryAt < 0 ||
    (retry.lastError !== undefined && typeof retry.lastError !== "string")
  )
    throw new Error("Invalid LogDO persisted D1 retry");
  return retry;
}

/** Retry metadata is derived scheduling state, not a receipt or WAL.
 * Only recover malformed contents; storage I/O errors remain fatal. */
export function recoverD1RetryState(
  storage: WalStorage,
  now: number,
  jitterMs: () => number,
  report: (error: unknown) => void,
): D1RetryState | null {
  const row = storage.sql.exec("SELECT v FROM meta WHERE k = 2").toArray()[0];
  if (!row) return null;
  try {
    return parseD1RetryState(String(row.v));
  } catch (error) {
    const retry = { failures: 1, retryAt: d1RetryAt(now, 1, jitterMs()) };
    storage.sql
      .exec("UPDATE meta SET v=? WHERE k=2", JSON.stringify(retry))
      .toArray();
    report(error);
    return retry;
  }
}

export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

/** Each task owns its deadline; D1 backoff never shifts another task. */
export function nextLogAlarmAt(deadlines: LogDeadlines): number | null {
  const values = [
    deadlines.lifecycleAt,
    deadlines.d1At,
    deadlines.dependencyAt,
    deadlines.checkpointAt,
    deadlines.gcAt,
  ].filter((value): value is number => value !== null && value !== undefined);
  if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw new Error("Invalid LogDO deadline");
  }
  return values.length > 0 ? Math.min(...values) : null;
}

/** Only one physical alarm exists, with no alarm when every queue is idle. */
export async function reconcileLogAlarm(
  storage: AlarmStorage,
  deadlines: LogDeadlines,
): Promise<number | null> {
  const next = nextLogAlarmAt(deadlines);
  const current = await storage.getAlarm();
  if (next === current) return next;
  if (next === null) await storage.deleteAlarm();
  else await storage.setAlarm(next);
  return next;
}

export function d1RetryAt(
  failedAt: number,
  failures: number,
  jitterMs: number,
): number {
  if (
    !Number.isSafeInteger(failedAt) ||
    failedAt < 0 ||
    !Number.isSafeInteger(failures) ||
    failures < 1 ||
    !Number.isSafeInteger(jitterMs) ||
    jitterMs < 0 ||
    jitterMs > 30_000
  ) {
    throw new Error("Invalid LogDO D1 retry input");
  }
  return (
    failedAt +
    Math.min(15 * 60_000, 30_000 * 2 ** Math.min(failures - 1, 10)) +
    jitterMs
  );
}

import type { CollectionStatus } from "./ae";

export const DO_REPORT_LIMIT = 20;
export const DO_REPORT_BUDGET_MS = 8000;
export const DO_REPORT_METRICS = [
  "bufferedVisits",
  "dirtyVisits",
  "bufferedCustomEvents",
  "openStale",
  "openTimedOut",
  "openHardAged",
  "openFutureSkewed",
  "stuckDirtyVisits",
  "dirtyCustomEvents",
  "stuckDirtyCustomEvents",
  "flushAttempts",
  "v1MaxRowFlushAttempts",
  "cursorLag",
  "tailBytes",
  "headBytes",
  "checkpointBytes",
  "hotVisits",
  "coldVisits",
  "hotOverflow",
  "sessions",
  "dependencies",
  "quarantined",
  "walLinesRead",
  "walBlocksRead",
  "walBytesRead",
  "coldSegmentsRead",
  "coldBytesRead",
  "visitHeap",
  "sessionHeap",
  "idleHeap",
  "overflowIdleHeap",
  "detachedHeap",
  "alarmMissing",
  "alarmOverdueMs",
  "backoffMs",
] as const;
type Metric = (typeof DO_REPORT_METRICS)[number];
export type SafeDoDiagnostic = {
  engine: "v1" | "v2";
  complete: boolean;
  metrics: Partial<Record<Metric, number>>;
};
type AggregateMetric = { observed: number; sum: number; max: number };
export type DoReport = {
  status: CollectionStatus;
  coverage: {
    requested: number;
    observed: number;
    failed: number;
    complete: number;
  };
  engines: { v1: number; v2: number };
  metrics: Partial<Record<Metric, AggregateMetric>>;
};

export function safeDoDiagnostic(value: unknown): SafeDoDiagnostic | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("engine" in value) ||
    !("complete" in value) ||
    !("metrics" in value) ||
    (value.engine !== "v1" && value.engine !== "v2") ||
    typeof value.complete !== "boolean" ||
    !value.metrics ||
    typeof value.metrics !== "object"
  )
    return null;
  const metrics: SafeDoDiagnostic["metrics"] = {};
  const raw = value.metrics as Record<string, unknown>;
  for (const key of DO_REPORT_METRICS) {
    const n = raw[key];
    if (
      typeof n === "number" &&
      Number.isFinite(n) &&
      n >= 0 &&
      n <= Number.MAX_SAFE_INTEGER
    )
      metrics[key] = n;
  }
  return { engine: value.engine, complete: value.complete, metrics };
}
export function emptyDoReport(
  status: CollectionStatus = "unavailable",
): DoReport {
  return {
    status,
    coverage: { requested: 0, observed: 0, failed: 0, complete: 0 },
    engines: { v1: 0, v2: 0 },
    metrics: {},
  };
}
/** Invocation-local only; selects a bounded rotating subset and never retains site IDs in the report. */
export class DoReportCollector {
  private readonly deadline = Date.now() + DO_REPORT_BUDGET_MS;
  private readonly report = emptyDoReport("no_data");
  private closed = false;
  private resolve!: () => void;
  private readonly finished = new Promise<void>((resolve) => {
    this.resolve = resolve;
  });
  private total = 0;
  constructor(private readonly scheduledTime: number) {}
  select<T>(sites: T[]): { selected: T[]; rest: T[] } {
    if (!this.active) return { selected: [], rest: sites };
    this.total = sites.length;
    const count = Math.min(DO_REPORT_LIMIT, sites.length);
    const start = sites.length
      ? (Math.floor(this.scheduledTime / 86400000) * DO_REPORT_LIMIT) %
        sites.length
      : 0;
    const indices = new Set(
      Array.from({ length: count }, (_, i) => (start + i) % sites.length),
    );
    this.report.coverage.requested = count;
    return {
      selected: sites.filter((_, i) => indices.has(i)),
      rest: sites.filter((_, i) => !indices.has(i)),
    };
  }
  get active() {
    return !this.closed && Date.now() < this.deadline;
  }
  observe(value: unknown) {
    if (!this.active) return;
    const sample = safeDoDiagnostic(value);
    if (!sample) {
      this.report.coverage.failed++;
      this.finishIfComplete();
      return;
    }
    this.report.coverage.observed++;
    this.report.engines[sample.engine]++;
    if (sample.complete) this.report.coverage.complete++;
    for (const key of DO_REPORT_METRICS) {
      const n = sample.metrics[key];
      if (n === undefined) continue;
      const row = this.report.metrics[key] ?? { observed: 0, sum: 0, max: 0 };
      row.observed++;
      row.sum += n;
      row.max = Math.max(row.max, n);
      this.report.metrics[key] = row;
    }
    this.finishIfComplete();
  }
  private finishIfComplete() {
    if (
      this.report.coverage.observed + this.report.coverage.failed ===
      this.report.coverage.requested
    )
      this.finish();
  }
  fail() {
    this.report.status = "failed";
    this.finish();
  }
  finish() {
    this.closed = true;
    this.resolve();
  }
  async result(): Promise<DoReport> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.finished,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, this.deadline - Date.now()));
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    this.finish();
    const c = this.report.coverage;
    this.report.status =
      c.observed > 0
        ? c.complete === this.total && c.observed === c.requested
          ? "ready"
          : "partial"
        : c.requested || this.report.status === "failed"
          ? "failed"
          : "no_data";
    return this.report;
  }
}

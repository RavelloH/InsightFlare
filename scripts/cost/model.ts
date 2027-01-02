import {
  LOG_RETENTION_MONTHS,
  rateOf,
  type Resource,
  RESOURCES,
} from "./pricing";

export type Usage = Partial<Record<Resource, number>>;

/** What one step of the write path used in the window. */
export interface StepUsage extends Usage {
  /** Part of `logGb` that Cloudflare writes itself, one event per call. */
  invocationLogGb?: number;
  /** Part of `aePoints` that counts calls instead of analytics records. */
  invocationPoints?: number;
}

export const WRITE_STEPS = ["submit", "ingest", "alarm", "reconcile"] as const;
export type WriteStep = (typeof WRITE_STEPS)[number];

export const STEP_LABELS: Record<WriteStep, string> = {
  submit: "Worker receives the request (/submit, /collect)",
  ingest: "Durable Object appends the record (/ingest)",
  alarm: "Alarm: flush to D1, lifecycle, checkpoint",
  reconcile: "Half-hourly sweep over all sites (/reconcile)",
};

export interface Snapshot {
  schema: 1;
  script: string;
  from: string;
  to: string;
  /** Records accepted in the window: the denominator for comparisons. */
  records: number;
  steps: Record<WriteStep, StepUsage>;
  /** The rest of this Worker: script delivery, cron, dashboards, API. */
  otherInScript: Usage;
  /** Every other Worker, Durable Object and database of the account. */
  otherInAccount: Usage;
  /** Stored data at the end of the window, in GB. */
  stored?: {
    d1: number;
    objects: number;
    accountD1: number;
    accountObjects: number;
    /** Growth of this Worker's D1 database during the window. */
    d1Added: number;
  };
  /** D1 rows written per table, by all statements. */
  d1Tables?: Record<string, number>;
  /** Measured twice or taken from samples; printed so nobody has to guess. */
  checks: Record<string, string | number>;
}

export function addUsage(...usages: Usage[]): Usage {
  const total: Usage = {};
  for (const resource of RESOURCES)
    for (const usage of usages)
      if (usage[resource] !== undefined)
        total[resource] = (total[resource] ?? 0) + usage[resource];
  return total;
}

export function scaleUsage(usage: Usage, factor: number): Usage {
  const scaled: Usage = {};
  for (const resource of RESOURCES)
    if (usage[resource] !== undefined)
      scaled[resource] = usage[resource] * factor;
  return scaled;
}

/** Stored log volume follows from ingested volume and the 7-day retention. */
export function withLogStorage(usage: Usage): Usage {
  return usage.logGb === undefined
    ? usage
    : { ...usage, logStorageGbMonth: usage.logGb * LOG_RETENTION_MONTHS };
}

/** List price: every unit billed, as if the included amounts were used up. */
export function listPrice(usage: Usage, resource: Resource): number {
  const rate = rateOf(resource);
  return ((usage[resource] ?? 0) / rate.per) * rate.usd;
}

export interface PriceOptions {
  /** Count resources with a published price that is not charged yet. */
  planned?: boolean;
}

const counted = (resource: Resource, { planned = false }: PriceOptions) =>
  planned || !rateOf(resource).planned;

export function listTotal(usage: Usage, options: PriceOptions = {}): number {
  return RESOURCES.reduce(
    (sum, resource) =>
      counted(resource, options) ? sum + listPrice(usage, resource) : sum,
    0,
  );
}

/** What a month of account usage costs above the included amounts. */
export function overage(usage: Usage, resource: Resource): number {
  const rate = rateOf(resource);
  const over = Math.max(0, (usage[resource] ?? 0) - rate.included) / rate.per;
  // Rounding must not turn floating-point dust into a whole unit.
  return (
    (rate.roundsUp ? Math.max(0, Math.ceil(over - 1e-9)) : over) * rate.usd
  );
}

export function overageTotal(usage: Usage, options: PriceOptions = {}): number {
  return RESOURCES.reduce(
    (sum, resource) =>
      counted(resource, options) ? sum + overage(usage, resource) : sum,
    0,
  );
}

export const windowDays = (snapshot: Snapshot) =>
  (Date.parse(snapshot.to) - Date.parse(snapshot.from)) / 86_400_000;

export const writeUsage = (snapshot: Snapshot): Usage =>
  withLogStorage(addUsage(...WRITE_STEPS.map((step) => snapshot.steps[step])));

/** A 30-day month at this window's pace, with the write path times `growth`. */
export function monthlyAccountUsage(snapshot: Snapshot, growth = 1): Usage {
  const month = 30 / windowDays(snapshot);
  return withLogStorage(
    scaleUsage(
      addUsage(
        scaleUsage(writeUsage(snapshot), growth),
        snapshot.otherInScript,
        snapshot.otherInAccount,
      ),
      month,
    ),
  );
}

/** Growth of the write path at which a resource passes its included amount. */
export function growthToOverage(
  snapshot: Snapshot,
  resource: Resource,
): number | null {
  const all = monthlyAccountUsage(snapshot, 1)[resource] ?? 0;
  const rest = monthlyAccountUsage(snapshot, 0)[resource] ?? 0;
  const write = all - rest;
  if (write <= 0) return null;
  return Math.max(0, (rateOf(resource).included - rest) / write);
}

export interface WhatIf {
  /** `invocation_logs = false`: Cloudflare's own event per call goes away. */
  noInvocationLogs?: boolean;
  /** Share of the Worker's own log records that is still written, 0 to 1. */
  logSample?: number;
  /** Every n /submit requests of the window become one. */
  mergeRequests?: number;
  /** Every n Durable Object calls become one; needs a code change. */
  mergeDoCalls?: number;
  /** D1 rows no longer written in this window, for example by one index. */
  d1RowsSaved?: number;
}

const atLeastOne = (value: number | undefined, name: string) => {
  if (value !== undefined && !(value >= 1))
    throw new Error(`${name} must be 1 or more`);
  return value ?? 1;
};

/** Apply a planned change to a measured window. CPU and duration stay as
 * measured, so merging requests is never credited with more than it proves. */
export function applyWhatIf(snapshot: Snapshot, change: WhatIf): Snapshot {
  const sample = change.logSample ?? 1;
  if (!(sample >= 0 && sample <= 1))
    throw new Error("logSample must be between 0 and 1");
  const merge: Record<WriteStep, number> = {
    submit: atLeastOne(change.mergeRequests, "mergeRequests"),
    ingest: atLeastOne(change.mergeDoCalls, "mergeDoCalls"),
    alarm: 1,
    reconcile: 1,
  };
  const steps = {} as Snapshot["steps"];
  for (const name of WRITE_STEPS) {
    const step = snapshot.steps[name];
    const calls = 1 / merge[name];
    const fromCloudflare = step.invocationLogGb ?? 0;
    const own = (step.logGb ?? 0) - fromCloudflare;
    const invocationLogGb = change.noInvocationLogs
      ? 0
      : fromCloudflare * calls;
    const points = step.invocationPoints ?? 0;
    steps[name] = {
      ...step,
      invocationLogGb,
      logGb: invocationLogGb + own * sample * calls,
      invocationPoints: points * calls,
      aePoints: (step.aePoints ?? 0) - points + points * calls,
      workerRequests: (step.workerRequests ?? 0) * calls,
      doRequests: (step.doRequests ?? 0) * calls,
      // One call appends its records as one row.
      doRowsWritten: (step.doRowsWritten ?? 0) * calls,
    };
  }
  if (change.d1RowsSaved !== undefined)
    steps.alarm.d1RowsWritten = Math.max(
      0,
      (steps.alarm.d1RowsWritten ?? 0) - change.d1RowsSaved,
    );
  return { ...snapshot, steps };
}

const isUsage = (usage: object | undefined) =>
  !!usage &&
  Object.values(usage).every(
    (value) => typeof value === "number" && value >= 0 && value < Infinity,
  );

export function parseSnapshot(text: string): Snapshot {
  const value = JSON.parse(text) as Snapshot;
  if (
    value?.schema !== 1 ||
    !(value.records > 0) ||
    !(windowDays(value) > 0) ||
    !WRITE_STEPS.every((step) => isUsage(value.steps?.[step])) ||
    !isUsage(value.otherInScript) ||
    !isUsage(value.otherInAccount)
  )
    throw new Error("Not a cost snapshot: run the collect command first");
  return value;
}

/** Answers of docker/runtime/observability.mjs, for the system performance page. */
type Dataset = "requests" | "invocations" | "runtime";

export interface LocalRuntimeStatus {
  level: string;
  bytes: number;
  limitBytes: number;
  startedAt: number;
  lastStoredAt: number | null;
  /** UTC days, oldest first. */
  firstDay: Record<Dataset, string | null>;
  retentionDays: Record<Dataset, number>;
  dropped: { ordinary: number; errors: number };
  paused: string | null;
  damaged: { dataset: Dataset; day: string }[];
}

type Numbers<Name extends string> = Record<Name, number | null>;

export type LocalRuntimePoint = { at: number } & Numbers<
  | "intervalMs"
  | "workerdCpuMs"
  | "databaseCpuMs"
  | "observabilityCpuMs"
  | "processors"
  /** Of the busiest minute, as a share of all processors. */
  | "cpuShareMax"
  /** Of the three processes together. */
  | "processesMemoryBytes"
  | "memoryBytes"
  | "memoryLimitBytes"
  | "workerdMemoryBytes"
  | "databaseMemoryBytes"
  | "observabilityMemoryBytes"
  | "databaseLoopDelayMaxMs"
  | "mainDatabaseBytes"
  | "mainWalBytes"
  | "volumeFreeBytes"
  | "writeWaitMaxMs"
  | "shortWaitMaxMs"
  | "reportWaitMaxMs"
  | "reportRunMaxMs"
  | "writeQueuedMax"
  | "reportQueuedMax"
  | "droppedOrdinary"
  | "droppedErrors"
  | `${"write" | "short" | "report"}${"TimedOut" | "Refused"}`
>;

export interface LocalRuntimeResponse {
  available: boolean;
  status: LocalRuntimeStatus | null;
  series: LocalRuntimePoint[];
}

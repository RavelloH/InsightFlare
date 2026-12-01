import type { DependencyState, ReducerState } from "@/lib/edge/ingest/v2/state";

const INITIAL_RETRY_MS = 60_000;
const MAX_RETRY_MS = 60 * 60_000;

export function dependencyKey(
  kind: DependencyState["kind"],
  id: string,
): string {
  return `${kind}\u0000${id}`;
}

export function enqueueDependency(
  state: ReducerState,
  kind: DependencyState["kind"],
  id: string,
  visitId: string,
  seq: number,
  now: number,
): void {
  state.dependencies.set(dependencyKey(kind, id), {
    kind,
    visitId,
    seq,
    firstAt: now,
    attempts: 0,
    nextDueAt: now + INITIAL_RETRY_MS,
  });
}

export function wakeVisitDependencies(
  state: ReducerState,
  visitId: string,
  eventIds: readonly string[],
  now: number,
): void {
  const keys = [
    dependencyKey("identify", visitId),
    dependencyKey("performance", visitId),
    ...eventIds.map((id) => dependencyKey("event", id)),
  ];
  for (const key of keys) {
    const dependency = state.dependencies.get(key);
    if (dependency?.visitId === visitId)
      dependency.nextDueAt = Math.min(dependency.nextDueAt, now);
  }
}

export function markDependencyFailure(
  state: ReducerState,
  key: string,
  now: number,
): void {
  const dependency = state.dependencies.get(key);
  if (!dependency) throw new Error(`Unknown LogDO dependency ${key}`);
  dependency.attempts += 1;
  dependency.nextDueAt =
    now +
    Math.min(
      MAX_RETRY_MS,
      INITIAL_RETRY_MS * 2 ** Math.min(dependency.attempts - 1, 10),
    );
}

export function dueDependencies(
  state: ReducerState,
  now: number,
  limit: number,
): Array<[string, DependencyState]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 400)
    throw new Error("Invalid LogDO dependency budget");
  return [...state.dependencies]
    .filter(([, dependency]) => dependency.nextDueAt <= now)
    .sort((a, b) => a[1].nextDueAt - b[1].nextDueAt || a[1].seq - b[1].seq)
    .slice(0, limit);
}

/** Session edge ordering matches D1 started_at, visit_id ordering. */
export type SessionPathEdge = readonly [
  at: number,
  visitId: string,
  path: string,
];
export type SessionPathSeed = readonly [
  sessionId: string,
  first: SessionPathEdge | null,
  last: SessionPathEdge | null,
];
export type SessionPathDeltas = Readonly<
  Partial<Record<"entry" | "exit", readonly (readonly [string, number])[]>>
>;
export const SESSION_PATH_SEED_MAX_BYTES = 64 * 1024;
const MAX_SESSIONS = 2048,
  MAX_KEYS = 512,
  MAX_TRACKED_BYTES = 256 * 1024;
const compare = (a: SessionPathEdge, b: SessionPathEdge) =>
  a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
const validId = (id: unknown): id is string =>
  typeof id === "string" &&
  id.length > 0 &&
  id.length <= 128 &&
  id.trim() === id;
function validEdge(edge: unknown): edge is SessionPathEdge {
  return (
    Array.isArray(edge) &&
    edge.length === 3 &&
    Number.isSafeInteger(edge[0]) &&
    edge[0] >= 0 &&
    validId(edge[1]) &&
    typeof edge[2] === "string" &&
    edge[2].length > 0 &&
    edge[2].length <= 512 &&
    edge[2].trim() === edge[2]
  );
}
const edgeBytes = (edge: SessionPathEdge | null) =>
  edge ? 64 + 2 * (edge[1].length + edge[2].length) : 0;
type Edges = { first: SessionPathEdge | null; last: SessionPathEdge | null };
function updated(old: Edges, edge: SessionPathEdge): Edges {
  return {
    first: !old.first || compare(edge, old.first) < 0 ? edge : old.first,
    last: !old.last || compare(edge, old.last) > 0 ? edge : old.last,
  };
}
/** Reuse only raw recent rows, with no second read or whole-report sort.
 * A candidate is emitted only when its raw count equals the whole-report
 * session count. Missing older visits cannot be treated as empty paths. */
export function createSessionPathSeedCollector() {
  let candidates: Map<string, Edges & { count: number }> | null = new Map(),
    bytes = 0;
  return {
    add(sessionId: string, visitId: unknown, at: number, path: unknown) {
      if (
        !candidates ||
        !validId(sessionId) ||
        !validId(visitId) ||
        typeof path !== "string" ||
        !Number.isSafeInteger(at) ||
        at < 0
      )
        return;
      const value = path.trim();
      if (value.length > 512) {
        candidates = null;
        return;
      }
      const previous = candidates.get(sessionId);
      const old = previous ?? { first: null, last: null, count: 0 };
      const next = value ? updated(old, [at, visitId, value]) : old;
      bytes +=
        edgeBytes(next.first) +
        edgeBytes(next.last) -
        edgeBytes(old.first) -
        edgeBytes(old.last) +
        (previous ? 0 : sessionId.length * 2 + 64);
      if (
        (!previous && candidates.size >= MAX_SESSIONS) ||
        bytes > MAX_TRACKED_BYTES
      ) {
        candidates = null;
        return;
      }
      candidates.set(sessionId, { ...next, count: old.count + 1 });
    },
    read(
      allCounts: ReadonlyMap<string, number>,
    ): readonly SessionPathSeed[] | undefined {
      if (!candidates) return undefined;
      const result: SessionPathSeed[] = [];
      for (const [id, edges] of candidates) {
        if (edges.count !== allCounts.get(id)) continue;
        result.push([id, edges.first, edges.last]);
      }
      return result.length ? result : undefined;
    },
  };
}
/** Fixed-cut session contributions, not PV counters. Parent guarantees each
 * accepted post-cut visit is activated once. Unknown historical edges are
 * ignored, never inferred from a previous presence event. */
export function createSessionPathProjection(fromMs: number) {
  const sessions = new Map<string, Edges>(),
    deltas = [new Map<string, number>(), new Map<string, number>()] as const;
  let bytes = 0,
    valid = true,
    dirty = false,
    installed = false,
    cached: SessionPathDeltas | undefined;
  const dispose = () => {
    valid = false;
    sessions.clear();
    for (const map of deltas) map.clear();
    cached = undefined;
  };
  const set = (id: string, old: Edges | undefined, next: Edges) => {
    const change =
      edgeBytes(next.first) +
      edgeBytes(next.last) -
      (old ? edgeBytes(old.first) + edgeBytes(old.last) : 0) +
      (old ? 0 : id.length * 2 + 64);
    if (
      (!old && sessions.size >= MAX_SESSIONS) ||
      bytes + change > MAX_TRACKED_BYTES
    ) {
      dispose();
      return false;
    }
    bytes += change;
    sessions.set(id, next);
    return true;
  };
  const add = (map: Map<string, number>, path: string, amount: number) => {
    const next = (map.get(path) ?? 0) + amount;
    if (next === 0) map.delete(path);
    else {
      if (!map.has(path) && map.size >= MAX_KEYS) {
        dispose();
        return false;
      }
      map.set(path, next);
    }
    return true;
  };
  const move = (
    map: Map<string, number>,
    old: SessionPathEdge | null,
    next: SessionPathEdge | null,
  ) => {
    if (old?.[2] === next?.[2]) return true;
    dirty = true;
    return (!old || add(map, old[2], -1)) && (!next || add(map, next[2], 1));
  };
  return {
    install(seed: readonly SessionPathSeed[] | undefined) {
      if (!valid || installed) return;
      installed = true;
      if (seed === undefined) return;
      if (!Array.isArray(seed) || seed.length > MAX_SESSIONS) {
        dispose();
        return;
      }
      // Validate bounds before retaining any wire data.
      let estimated = 0;
      for (const row of seed) {
        if (!Array.isArray(row) || row.length !== 3) {
          dispose();
          return;
        }
        const [id, first, last] = row;
        if (
          !validId(id) ||
          sessions.has(id) ||
          (first === null) !== (last === null) ||
          (first !== null && (!validEdge(first) || first[0] >= fromMs)) ||
          (last !== null && (!validEdge(last) || last[0] >= fromMs)) ||
          (first && last && compare(first, last) > 0)
        ) {
          dispose();
          return;
        }
        estimated += id.length * 2 + edgeBytes(first) + edgeBytes(last) + 64;
        if (estimated > MAX_TRACKED_BYTES) {
          dispose();
          return;
        }
        if (!set(id, undefined, { first, last })) return;
      }
    },
    observe(
      sessionId: string | undefined,
      visitId: string,
      at: number,
      path: string | undefined,
      newToReport: boolean | undefined,
    ) {
      if (
        !valid ||
        !installed ||
        at < fromMs ||
        !validId(sessionId) ||
        !validId(visitId) ||
        typeof path !== "string"
      )
        return;
      const value = path.trim();
      if (!value) return;
      const edge: SessionPathEdge = [at, visitId, value];
      if (!validEdge(edge)) {
        dispose();
        return;
      }
      const old = sessions.get(sessionId);
      if (!old && newToReport !== true) return;
      const previous = old ?? { first: null, last: null },
        next = updated(previous, edge);
      if (old && next.first === old.first && next.last === old.last) return;
      if (!set(sessionId, old, next)) return;
      if (!move(deltas[0], previous.first, next.first)) return;
      move(deltas[1], previous.last, next.last);
    },
    read(): SessionPathDeltas | undefined {
      if (!valid) return undefined;
      if (dirty) {
        cached = { entry: [...deltas[0]], exit: [...deltas[1]] };
        dirty = false;
      }
      return cached;
    },
    dispose,
  };
}

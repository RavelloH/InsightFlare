import type { ControlLine } from "./lines";
import type { ColdVisitReference, ReducerState, VisitState } from "./state";
import type { VisitorCandidate } from "./visitor-index";
import {
  appendWalLineInTransaction,
  readWalMeta,
  type WalStorage,
  walTransaction,
} from "./wal";

const SEGMENT_TARGET_BYTES = 128 * 1024;
const BUCKET_MS = 10 * 60_000;
const DEFAULT_IDLE_MS = 30 * 60_000;
const COLD_RETENTION_MS = 12 * 60 * 60_000;
const encoder = new TextEncoder();

interface ColdItem {
  id: string;
  dseq: number;
  visit: VisitState;
}

interface ColdSegment {
  bucket: number;
  items: ColdItem[];
}

interface IndexedColdSegment {
  bucket: number;
  itemsById: Map<string, ColdItem>;
}

function deadline(visit: VisitState): number {
  if (visit.status === "open" || visit.status === "hidden_pending") {
    return visit.lastActivityAt + COLD_RETENTION_MS;
  }
  return (visit.finalizedAt ?? visit.lastActivityAt) + COLD_RETENTION_MS;
}

function candidate(visit: VisitState): VisitorCandidate {
  const r = visit.pageview;
  return {
    siteId: r.siteId,
    visitorId: r.visitorId,
    visitId: r.visitId,
    sessionId: r.sessionId,
    status: visit.status,
    lastActivityAt: visit.lastActivityAt,
    startedAt: r.startedAt,
    hostname: r.hostname,
    pathname: r.pathname,
    queryString: r.queryString,
    hashFragment: r.hashFragment,
    country: r.country,
    source: "local",
  };
}

function parseSegment(payload: string): IndexedColdSegment {
  const segment = JSON.parse(payload) as ColdSegment;
  if (!Number.isSafeInteger(segment.bucket) || !Array.isArray(segment.items)) {
    throw new Error("Invalid LogDO cold segment");
  }
  const itemsById = new Map<string, ColdItem>();
  for (const item of segment.items) {
    if (!itemsById.has(item.id)) {
      itemsById.set(item.id, item);
    }
  }
  return { bucket: segment.bucket, itemsById };
}

/** Invocation-scoped cache: sealed segments are immutable, even after demotion. */
export class ColdVisitReader {
  private readonly segments = new Map<number, IndexedColdSegment>();
  segmentsRead = 0;
  bytesRead = 0;

  constructor(private readonly storage: WalStorage) {}

  read(id: string, reference: ColdVisitReference): VisitState {
    let segment = this.segments.get(reference.segmentId);
    if (!segment) {
      const rows = this.storage.sql
        .exec("SELECT p FROM coldv WHERE segment_id = ?", reference.segmentId)
        .toArray() as unknown as Array<{ p: string }>;
      if (rows.length !== 1)
        throw new Error(`Missing LogDO cold segment ${reference.segmentId}`);
      segment = parseSegment(rows[0]!.p);
      this.segments.set(reference.segmentId, segment);
      this.segmentsRead += 1;
      this.bytesRead += encoder.encode(rows[0]!.p).byteLength;
    }
    const item = segment.itemsById.get(id);
    if (
      !item ||
      item.dseq !== reference.dseq ||
      item.visit.lastSeq !== reference.dseq ||
      item.visit.pvSeq !== reference.pvSeq ||
      item.visit.pageview.visitId !== id ||
      Math.floor(reference.deadline / BUCKET_MS) !== segment.bucket
    ) {
      throw new Error(`Stale LogDO cold Visit ${id}`);
    }
    return structuredClone(item.visit);
  }
}

/** Load exactly one immutable segment and reject a stale directory reference. */
export function readColdVisit(
  storage: WalStorage,
  id: string,
  reference: ColdVisitReference,
): VisitState {
  return new ColdVisitReader(storage).read(id, reference);
}

/** Deterministic state transition; storage access belongs to the engine. */
export function applyDemoteLine(
  state: ReducerState,
  line: Extract<ControlLine, { k: "demote" }>,
): void {
  if (line.s !== state.seq + 1) throw new Error("Noncontiguous LogDO demote");
  for (const [id, [, dseq]] of Object.entries(line.b)) {
    const visit = state.visits.get(id);
    if (!visit || visit.lastSeq !== dseq || state.coldDirectory.has(id)) {
      throw new Error(`Invalid LogDO demote reference ${id}`);
    }
  }
  for (const [id, [segmentId, dseq]] of Object.entries(line.b)) {
    const visit = state.visits.get(id)!;
    const reference: ColdVisitReference = {
      segmentId,
      dseq,
      deadline: deadline(visit),
      pvSeq: visit.pvSeq,
      candidate: candidate(visit),
    };
    state.coldDirectory.set(id, reference);
    state.visits.delete(id);
  }
  state.seq = line.s;
}

/** Prepare immutable cold segments and the matching WAL line in one transaction. */
export function writeColdDemotion(
  storage: WalStorage,
  state: ReducerState,
  ids: readonly string[],
  now: number,
  minimumIdleMs = DEFAULT_IDLE_MS,
): Extract<ControlLine, { k: "demote" }> | null {
  if (ids.length === 0) return null;
  if (new Set(ids).size !== ids.length)
    throw new Error("Duplicate LogDO demote Visit");
  const items: ColdItem[] = ids.map((id) => {
    const visit = state.visits.get(id);
    if (!visit) throw new Error(`Unknown LogDO demote Visit ${id}`);
    if (
      visit.status === "hidden_pending" ||
      (visit.status !== "open" && visit.durationSource !== "hidden") ||
      now - visit.lastActivityAt < minimumIdleMs
    ) {
      throw new Error(`LogDO Visit is not cold eligible ${id}`);
    }
    return { id, dseq: visit.lastSeq, visit: structuredClone(visit) };
  });
  items.sort((a, b) => deadline(a.visit) - deadline(b.visit));
  return walTransaction(storage, () => {
    const meta = readWalMeta(storage);
    if (!meta || meta.seq !== state.seq)
      throw new Error("LogDO cold demotion has stale WAL head");
    let nextId = meta.nextColdSegmentId;
    const bindings: Record<string, [number, number]> = {};
    let segment: { bucket: number; items: string[]; bytes: number } | null =
      null;
    let segmentId = nextId;
    const seal = () => {
      if (!segment) return;
      const payload = `{"bucket":${segment.bucket},"items":[${segment.items.join(",")}]}`;
      storage.sql
        .exec(
          "INSERT INTO coldv (segment_id, p) VALUES (?, ?)",
          segmentId,
          payload,
        )
        .toArray();
      nextId += 1;
      segment = null;
    };
    for (const item of items) {
      const bucket = Math.floor(deadline(item.visit) / BUCKET_MS);
      const serialized = JSON.stringify(item);
      const itemBytes = encoder.encode(serialized).byteLength;
      if (
        segment &&
        (segment.bucket !== bucket ||
          segment.bytes + 1 + itemBytes > SEGMENT_TARGET_BYTES)
      ) {
        seal();
      }
      if (!segment) {
        segmentId = nextId;
        segment = {
          bucket,
          items: [],
          bytes: encoder.encode(`{"bucket":${bucket},"items":[]}`).byteLength,
        };
      }
      segment.bytes += segment.items.length === 0 ? itemBytes : 1 + itemBytes;
      segment.items.push(serialized);
      bindings[item.id] = [segmentId, item.dseq];
    }
    seal();
    const line: Extract<ControlLine, { k: "demote" }> = {
      s: state.seq + 1,
      t: now,
      k: "demote",
      b: bindings,
    };
    appendWalLineInTransaction(storage, line, (next) => {
      next.nextColdSegmentId = nextId;
    });
    return line;
  });
}

/** Promotion is an in-memory cache move; replay can load the same exact version. */
export function promoteColdVisit(
  state: ReducerState,
  id: string,
  visit: VisitState,
): void {
  const reference = state.coldDirectory.get(id);
  if (
    !reference ||
    reference.dseq !== visit.lastSeq ||
    reference.pvSeq !== visit.pvSeq ||
    visit.pageview.visitId !== id
  ) {
    throw new Error(`Invalid LogDO cold promotion ${id}`);
  }
  state.coldDirectory.delete(id);
  state.visits.set(id, visit);
}

// Shared WebSocket snapshot wire contract. No storage or runtime dependencies.
export const WS_SNAPSHOT_EVENT_LIMIT = 5000;
export const WS_SNAPSHOT_VISIT_LIMIT = 1000;
export const WS_SNAPSHOT_BYTES_LIMIT = 2 * 1024 * 1024;
export const SNAPSHOT_BLOCK_ROWS = 64;
export const COMPACT_SNAPSHOT_PROTOCOL = "compact-v1";
export type RealtimeSnapshotProtocol =
  "legacy" | "bounded-v1" | typeof COMPACT_SNAPSHOT_PROTOCOL;

type WireRecord = Record<string, unknown>;
type DeltaBlock = [WireRecord, ...(WireRecord | unknown[])[]];

export function resolveSnapshotProtocol(
  value: string | null,
): RealtimeSnapshotProtocol {
  if (value === COMPACT_SNAPSHOT_PROTOCOL || value === "bounded-v1")
    return value;
  return "legacy";
}

function isRecord(value: unknown): value is WireRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** JSON-compatible input only. A differently shaped record is encoded literally.
 * Missing fields and null are distinct; no implicit defaults or field whitelist.
 */
function encodeBlock(rows: readonly WireRecord[]): DeltaBlock {
  const base = rows[0];
  const keys = Object.keys(base);
  const values = keys.map((key) => base[key]);
  const block: DeltaBlock = [base];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const rowKeys = Object.keys(row);
    if (rowKeys.length !== keys.length) {
      block.push(row);
      continue;
    }
    const delta: unknown[] = [];
    let wireIndex = 0;
    let compatible = true;
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      const before = values[index];
      const after = row[key];
      if (
        rowKeys[index] !== key ||
        (before === undefined) !== (after === undefined)
      ) {
        compatible = false;
        break;
      }
      if (before === undefined) continue;
      if (before !== after) delta.push(wireIndex, after);
      wireIndex++;
    }
    block.push(compatible ? delta : row);
  }
  return block;
}

export function encodeCompactRealtimeSnapshot(
  events: readonly WireRecord[],
  visits: readonly WireRecord[],
  activeNow: number,
  fromMs: number,
  toMs: number,
  byteLimit = WS_SNAPSHOT_BYTES_LIMIT,
  pendingOlderVisitsComplete?: boolean,
  durationFinalizationsV1?: boolean,
): string {
  const encoder = new TextEncoder();
  const eventParts: string[] = [];
  const visitParts: string[] = [];
  let remaining = byteLimit - 512;
  const append = (
    rows: readonly WireRecord[],
    parts: string[],
    countLimit: number,
  ) => {
    let offset = 0;
    const limit = Math.min(rows.length, countLimit);
    while (offset < limit) {
      const block = encodeBlock(
        rows.slice(offset, Math.min(offset + SNAPSHOT_BLOCK_ROWS, limit)),
      );
      const separator = parts.length ? 1 : 0;
      let count = block.length;
      let json = JSON.stringify(block);
      let bytes = encoder.encode(json).byteLength + separator;
      if (bytes > remaining) {
        // The final block may only partly fit. Prefix sizes are monotonic.
        let low = 0;
        let high = count - 1;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          const size =
            encoder.encode(JSON.stringify(block.slice(0, middle))).byteLength +
            separator;
          if (size <= remaining) low = middle;
          else high = middle - 1;
        }
        if (low === 0) break;
        count = low;
        json = JSON.stringify(block.slice(0, count));
        bytes = encoder.encode(json).byteLength + separator;
      }
      remaining -= bytes;
      parts.push(json);
      offset += count;
      if (count < block.length) break;
    }
    return offset === rows.length;
  };
  const eventsComplete = append(events, eventParts, WS_SNAPSHOT_EVENT_LIMIT);
  const visitsComplete = append(visits, visitParts, WS_SNAPSHOT_VISIT_LIMIT);
  const coverage = {
    fromMs,
    toMs,
    eventsComplete,
    visitsComplete,
    ...(pendingOlderVisitsComplete === undefined
      ? {}
      : { pendingOlderVisitsComplete }),
    ...(durationFinalizationsV1 ? { durationFinalizationsV1: true } : {}),
  };
  const envelope = JSON.stringify({
    type: "snapshot",
    data: { encoding: COMPACT_SNAPSHOT_PROTOCOL, activeNow, coverage },
  });
  const payload =
    envelope.slice(0, -2) +
    ',"eventBlocks":[' +
    eventParts.join(",") +
    '],"visitBlocks":[' +
    visitParts.join(",") +
    "]}}";
  if (encoder.encode(payload).byteLength > byteLimit)
    throw new Error("Snapshot envelope exceeds budget");
  return payload;
}

/** Reject malformed collections atomically instead of silently inventing facts.
 * Only the compact collection is decoded; legacy payloads use the old path.
 */
export function decodeSnapshotBlocks(
  value: unknown,
  limit: number,
): WireRecord[] | null {
  if (!Array.isArray(value) || value.length > limit) return null;
  const records: WireRecord[] = [];
  for (const block of value) {
    if (
      !Array.isArray(block) ||
      block.length === 0 ||
      block.length > SNAPSHOT_BLOCK_ROWS ||
      !isRecord(block[0]) ||
      records.length + block.length > limit
    )
      return null;
    const base = block[0];
    const keys = Object.keys(base);
    records.push(base);
    for (let i = 1; i < block.length; i++) {
      const delta = block[i];
      if (isRecord(delta)) {
        records.push(delta);
        continue;
      }
      if (
        !Array.isArray(delta) ||
        delta.length % 2 !== 0 ||
        delta.length > keys.length * 2
      )
        return null;
      const row = { ...base };
      let previous = -1;
      for (let j = 0; j < delta.length; j += 2) {
        const index = delta[j];
        if (
          typeof index !== "number" ||
          !Number.isInteger(index) ||
          index <= previous ||
          index >= keys.length
        )
          return null;
        // The spread already created an own data property for each key.
        row[keys[index]] = delta[j + 1];
        previous = index;
      }
      records.push(row);
    }
  }
  return records;
}

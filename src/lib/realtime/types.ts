import type { ZonedInterval } from "@/lib/analytics/time-zone";
import type {
  RealtimeEvent as RealtimeEntityEvent,
  RealtimeEventKind as RealtimeEntityEventKind,
  RealtimeSnapshotData as RealtimeEntitySnapshotData,
  RealtimeVisit as RealtimeEntityVisit,
} from "@/schemas/realtime";

import type { RealtimeDurationBaseline } from "./duration-projection";
import type { SessionPathSeed } from "./session-path-projection";

export type RealtimeConnectionState =
  "connecting" | "connected" | "disconnected" | "failed";

export const REALTIME_REFRESH_SNAPSHOT = "refresh-snapshot-v1";
export const REALTIME_REFRESH_SNAPSHOT_INTERVAL_MS = 30_000;
export const REALTIME_AUTHORIZATION_REVOKED = "authorization-revoked";
export const REALTIME_AUTHORIZATION_REVOKED_CLOSE_CODE = 4003;

// Optional distinct membership shares the existing total baseline byte budget.
export const REALTIME_DISTINCT_MAX_IDS = 10_000;
export const REALTIME_DISTINCT_MAX_ID_BYTES = 1024 * 1024;
export const REALTIME_IDENTITY_TREND_MAX_REFERENCES = 10_000;
/** Dictionary indices into distinct.visitorIds and distinct.sessionIds. */
export interface RealtimeIdentityTrendBaseline {
  readonly visitorIndicesByBucket: readonly (readonly number[])[];
  readonly firstBucketBySession: readonly number[];
}
export type RealtimeIdentityTrendBucket = readonly [
  startMs: number,
  endExclusiveMs: number,
  visitors: number,
  sessions: number,
  bounces?: number,
  totalDurationMs?: number,
];
export interface RealtimeDistinctBaseline {
  readonly visitorIds: readonly string[];
  readonly sessionIds: readonly string[];
  /** Sorted indices of sessions with exactly one pageview. Omitted if unavailable. */
  readonly singlePageSessionIndices?: readonly number[];
  /** Sorted indices of event-only sessions with zero pageviews. Omitted when empty. */
  readonly zeroVisitSessionIndices?: readonly number[];
}

/** Lossless cold membership. Fixed-width sorted bytes, not truncated hashes.
 * A separate bounded hot dictionary accounts for subsequent visit facts. */
export const REALTIME_PACKED_DISTINCT_MAX_IDS = 24_000;
export const REALTIME_PACKED_DISTINCT_MAX_BYTES = 384 * 1024;
export interface RealtimePackedDistinctBaseline {
  readonly encoding: "uuid-sha256-v1";
  readonly visitorUuids: string;
  readonly visitorHashes: string;
  readonly sessionHashes: string;
  readonly singletonBits: string;
  /** Optional bitset of event-only sessions with zero pageviews (disjoint from singletonBits). */
  readonly zeroVisitBits?: string;
}
const UUID_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_ID = /^[0-9a-f]{64}$/;
function writeIdentityBytes(id: string, target: Uint8Array, offset: number) {
  // The callers validate lowercase hexadecimal before encoding.
  const nibble = (code: number) => (code <= 57 ? code - 48 : code - 87);
  for (let i = 0; i < id.length; i += 2) {
    if (id.charCodeAt(i) === 45) i++;
    target[offset++] =
      (nibble(id.charCodeAt(i)) << 4) | nibble(id.charCodeAt(i + 1));
  }
}
type NativeByteEncoding = {
  fromHex?: (hex: string) => Uint8Array;
  fromBase64?: (base64: string) => Uint8Array;
};
const nativeByteEncoding = Uint8Array as typeof Uint8Array & NativeByteEncoding;
function encodeIdentityBytes(bytes: Uint8Array): string {
  const native = bytes as Uint8Array & { toBase64?: () => string };
  if (typeof native.toBase64 === "function") return native.toBase64();
  let binary = "";
  // Avoid exceeding argument limits on large reports.
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
export function packRealtimeDistinct(
  visitors: ReadonlySet<string>,
  sessions: ReadonlyMap<string, number>,
  views: number,
  bounces: number,
): RealtimePackedDistinctBaseline | null {
  if (
    !Number.isSafeInteger(views) ||
    views < 0 ||
    !Number.isSafeInteger(bounces) ||
    bounces < 0 ||
    visitors.size + sessions.size > REALTIME_PACKED_DISTINCT_MAX_IDS ||
    (visitors.size + sessions.size) * 16 > REALTIME_PACKED_DISTINCT_MAX_BYTES
  )
    return null;
  const uuids: string[] = [],
    hashes: string[] = [],
    sessionIds: string[] = [];
  let bytes = sessions.size * 32 + Math.ceil(sessions.size / 8);
  let count = 0,
    singles = 0,
    zeros = 0;
  for (const id of visitors) {
    if (UUID_ID.test(id)) {
      uuids.push(id);
      bytes += 16;
    } else if (SHA256_ID.test(id)) {
      hashes.push(id);
      bytes += 32;
    } else return null;
    if (bytes > REALTIME_PACKED_DISTINCT_MAX_BYTES) return null;
  }
  if (bytes > REALTIME_PACKED_DISTINCT_MAX_BYTES) return null;
  for (const [id, pages] of sessions) {
    if (!SHA256_ID.test(id) || !Number.isSafeInteger(pages) || pages < 0)
      return null;
    sessionIds.push(id);
    count += pages;
    if (pages === 1) singles++;
    else if (pages === 0) zeros++;
  }
  if (zeros > 0) {
    bytes += Math.ceil(sessions.size / 8);
    if (bytes > REALTIME_PACKED_DISTINCT_MAX_BYTES) return null;
  }
  if (!Number.isSafeInteger(count) || count > views || singles !== bounces)
    return null;
  const encode = (ids: string[], width: number) => {
    ids.sort();
    if (typeof nativeByteEncoding.fromHex === "function") {
      const hex =
        width === 16 ? ids.join("").replaceAll("-", "") : ids.join("");
      return encodeIdentityBytes(nativeByteEncoding.fromHex(hex));
    }
    const output = new Uint8Array(ids.length * width);
    for (let i = 0; i < ids.length; i++)
      writeIdentityBytes(ids[i], output, i * width);
    return encodeIdentityBytes(output);
  };
  const sessionHashes = encode(sessionIds, 32);
  const bits = new Uint8Array(Math.ceil(sessionIds.length / 8));
  const zeroBits =
    zeros > 0 ? new Uint8Array(Math.ceil(sessionIds.length / 8)) : null;
  sessionIds.forEach((id, i) => {
    const pages = sessions.get(id);
    if (pages === 1) bits[i >> 3] |= 1 << (i & 7);
    else if (pages === 0 && zeroBits) zeroBits[i >> 3] |= 1 << (i & 7);
  });
  return {
    encoding: "uuid-sha256-v1",
    visitorUuids: encode(uuids, 16),
    visitorHashes: encode(hashes, 32),
    sessionHashes,
    singletonBits: encodeIdentityBytes(bits),
    ...(zeroBits ? { zeroVisitBits: encodeIdentityBytes(zeroBits) } : {}),
  };
}
/** Validate and own the byte arrays. No historical strings or Map entries
 * are retained by the cold index. Unknown IDs stay in the hot dictionary. */
export function openPackedRealtimeDistinct(
  packed: RealtimePackedDistinctBaseline,
  views: number,
) {
  if (
    !packed ||
    packed.encoding !== "uuid-sha256-v1" ||
    !Number.isSafeInteger(views) ||
    views < 0
  )
    return null;
  const hasZeroBits = packed.zeroVisitBits !== undefined;
  const fields = hasZeroBits
    ? [
        packed.visitorUuids,
        packed.visitorHashes,
        packed.sessionHashes,
        packed.singletonBits,
        packed.zeroVisitBits!,
      ]
    : [
        packed.visitorUuids,
        packed.visitorHashes,
        packed.sessionHashes,
        packed.singletonBits,
      ];
  if (
    fields.some((field) => typeof field !== "string") ||
    fields.reduce((sum, field) => sum + field.length, 0) >
      Math.ceil(REALTIME_PACKED_DISTINCT_MAX_BYTES / 3) * 4 + 20
  )
    return null;
  const decode = (input: string) => {
    try {
      if (typeof nativeByteEncoding.fromBase64 === "function") {
        const bytes = nativeByteEncoding.fromBase64(input);
        return encodeIdentityBytes(bytes) === input ? bytes : null;
      }
      const binary = atob(input);
      if (btoa(binary) !== input) return null;
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    } catch {
      return null;
    }
  };
  const decoded = fields.map(decode);
  const [uuids, hashes, sessions, bits] = decoded;
  const zeroBits = hasZeroBits ? decoded[4] : null;
  if (
    !uuids ||
    !hashes ||
    !sessions ||
    !bits ||
    (hasZeroBits && !zeroBits) ||
    uuids.length % 16 ||
    hashes.length % 32 ||
    sessions.length % 32 ||
    uuids.length +
      hashes.length +
      sessions.length +
      bits.length +
      (zeroBits?.length ?? 0) >
      REALTIME_PACKED_DISTINCT_MAX_BYTES
  )
    return null;
  const visitorCount = uuids.length / 16 + hashes.length / 32;
  const sessionCount = sessions.length / 32;
  const expectedBitBytes = Math.ceil(sessionCount / 8);
  if (
    visitorCount + sessionCount > REALTIME_PACKED_DISTINCT_MAX_IDS ||
    bits.length !== expectedBitBytes ||
    (zeroBits && zeroBits.length !== expectedBitBytes)
  )
    return null;
  const compare = (
    a: Uint8Array,
    left: number,
    b: Uint8Array,
    right: number,
    width: number,
  ) => {
    for (let i = 0; i < width; i++) {
      const difference = a[left + i] - b[right + i];
      if (difference) return difference;
    }
    return 0;
  };
  for (const [array, width] of [
    [uuids, 16],
    [hashes, 32],
    [sessions, 32],
  ] as const)
    for (let at = width; at < array.length; at += width)
      if (compare(array, at - width, array, at, width) >= 0) return null;
  if (sessionCount % 8 && bits[bits.length - 1] >> (sessionCount % 8))
    return null;
  if (
    zeroBits &&
    sessionCount % 8 &&
    zeroBits[zeroBits.length - 1] >> (sessionCount % 8)
  )
    return null;
  let bounces = 0,
    zeroVisits = 0;
  for (let i = 0; i < sessionCount; i++) {
    const mask = 1 << (i & 7);
    const isSingle = Boolean(bits[i >> 3] & mask);
    const isZero = Boolean(zeroBits && zeroBits[i >> 3] & mask);
    if (isSingle && isZero) return null;
    if (isSingle) bounces++;
    if (isZero) zeroVisits++;
  }
  if (2 * (sessionCount - zeroVisits) - bounces > views) return null;
  const lookup = (id: string, array: Uint8Array, width: number) => {
    const needle = new Uint8Array(width);
    writeIdentityBytes(id, needle, 0);
    let low = 0,
      high = array.length / width;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const difference = compare(array, mid * width, needle, 0, width);
      if (difference < 0) low = mid + 1;
      else if (difference > 0) high = mid;
      else return mid;
    }
    return -1;
  };
  const observeSessionDelta = (id: string): -1 | 0 | 1 | null => {
    if (!SHA256_ID.test(id)) return null;
    const index = lookup(id, sessions, 32);
    if (index < 0) return null;
    const byteIndex = index >> 3;
    const mask = 1 << (index & 7);
    if (zeroBits && zeroBits[byteIndex] & mask) {
      zeroBits[byteIndex] &= ~mask;
      bits[byteIndex] |= mask;
      return 1;
    }
    if (bits[byteIndex] & mask) {
      bits[byteIndex] &= ~mask;
      return -1;
    }
    return 0;
  };
  return {
    visitorCount,
    sessionCount,
    bounces,
    hasVisitor(id: string) {
      return UUID_ID.test(id)
        ? lookup(id, uuids, 16) >= 0
        : SHA256_ID.test(id) && lookup(id, hashes, 32) >= 0;
    },
    /** null: absent; true: first transition from one to multiple pageviews. */
    observeSession(id: string): boolean | null {
      const delta = observeSessionDelta(id);
      if (delta === null) return null;
      return delta === -1;
    },
    /** null: absent; +1: 0->1 (becomes bounce); -1: 1->2 (leaves bounce); 0: 2->2. */
    observeSessionDelta,
  };
}
/** Initial SQL totals are exact; only subsequent membership tests are probabilistic.
 * Keep the two session classes disjoint and retain observed hot identities. */
export const REALTIME_BLOOM_MAX_BYTES = 384 * 1024;
export const REALTIME_BLOOM_BITS_PER_ID = 12;
const BLOOM_HASHES = 8;
interface RealtimeBloomMembership {
  readonly count: number;
  readonly bits: string;
}
export interface RealtimeBloomDistinctBaseline {
  readonly encoding: "bloom-double-hash-v1";
  readonly visitors: RealtimeBloomMembership;
  readonly singletonSessions: RealtimeBloomMembership;
  readonly multiPageSessions: RealtimeBloomMembership;
  /** Optional bloom filter of event-only sessions with zero pageviews. */
  readonly zeroVisitSessions?: RealtimeBloomMembership;
  /** Membership may cover a shorter fixed window than the exact SQL totals. */
  readonly totals?: {
    readonly visitors: number;
    readonly sessions: number;
    readonly bounces: number;
    readonly visitorFromMs: number;
    readonly sessionFromMs: number;
  };
}
function bloomByteLength(count: number) {
  return Math.ceil((count * REALTIME_BLOOM_BITS_PER_ID) / 8);
}
function bloomHashes(id: string): [number, number] {
  let a = 0x811c9dc5,
    b = 0x9e3779b9;
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x85ebca6b);
  }
  const mix = (n: number) => {
    n = Math.imul(n ^ (n >>> 16), 0x85ebca6b);
    n = Math.imul(n ^ (n >>> 13), 0xc2b2ae35);
    return (n ^ (n >>> 16)) >>> 0;
  };
  return [mix(a), mix(b)];
}
function bloomAccess(
  bytes: Uint8Array,
  id: string,
  insert: boolean,
  hashes?: readonly [number, number],
) {
  if (!bytes.length) return false;
  const modulus = bytes.length * 8;
  const [a, b] = hashes ?? bloomHashes(id);
  let position = a % modulus;
  const step = ((b | 1) >>> 0) % modulus;
  let found = true;
  for (let i = 0; i < BLOOM_HASHES; i++) {
    const mask = 1 << (position & 7),
      index = position >>> 3;
    if (!(bytes[index] & mask)) {
      if (!insert) return false;
      found = false;
      bytes[index] |= mask;
    }
    position += step;
    if (position >= modulus) position -= modulus;
  }
  return found;
}
type BloomVisitorMembers = Pick<ReadonlySet<string>, "size" | "keys">;
export function buildRealtimeBloomDistinct(
  visitors: BloomVisitorMembers,
  sessions: ReadonlyMap<string, number>,
  views: number,
  bounces: number,
  maxBytes = REALTIME_BLOOM_MAX_BYTES,
): RealtimeBloomDistinctBaseline | null {
  if (
    !Number.isSafeInteger(views) ||
    views < 0 ||
    !Number.isSafeInteger(bounces) ||
    bounces < 0 ||
    bounces > views ||
    bounces > sessions.size
  )
    return null;
  let total = 0,
    singles = 0,
    zeros = 0;
  for (const [id, pages] of sessions) {
    if (
      !id ||
      id.trim() !== id ||
      id.length > 128 ||
      !Number.isSafeInteger(pages) ||
      pages < 0
    )
      return null;
    total += pages;
    if (pages === 1) singles++;
    else if (pages === 0) zeros++;
  }
  if (singles !== bounces || !Number.isSafeInteger(total) || total > views)
    return null;
  const multiCount = sessions.size - bounces - zeros;
  const size = [visitors.size, bounces, multiCount, zeros].map(bloomByteLength);
  if (
    size.reduce((a, b) => a + b, 0) >
    Math.min(maxBytes, REALTIME_BLOOM_MAX_BYTES)
  )
    return null;
  const [v, one, many, zero] = size.map((n) => new Uint8Array(n));
  for (const id of visitors.keys()) {
    if (!id || id.trim() !== id || id.length > 128) return null;
    bloomAccess(v, id, true);
  }
  for (const [id, pages] of sessions) {
    bloomAccess(pages === 1 ? one : pages === 0 ? zero : many, id, true);
  }
  return {
    encoding: "bloom-double-hash-v1",
    visitors: { count: visitors.size, bits: encodeIdentityBytes(v) },
    singletonSessions: { count: bounces, bits: encodeIdentityBytes(one) },
    multiPageSessions: {
      count: multiCount,
      bits: encodeIdentityBytes(many),
    },
    ...(zeros > 0
      ? { zeroVisitSessions: { count: zeros, bits: encodeIdentityBytes(zero) } }
      : {}),
  };
}
/** Build only recent members; retain the exact whole-report scalar totals. */
export function buildRealtimeRecentBloomDistinct(
  visitors: BloomVisitorMembers,
  sessions: ReadonlyMap<string, number>,
  views: number,
  totals: NonNullable<RealtimeBloomDistinctBaseline["totals"]>,
  maxBytes: number,
): RealtimeBloomDistinctBaseline | null {
  let singles = 0;
  for (const pages of sessions.values()) if (pages === 1) singles++;
  const result = buildRealtimeBloomDistinct(
    visitors,
    sessions,
    views,
    singles,
    maxBytes,
  );
  return result ? { ...result, totals } : null;
}
export function openRealtimeBloomDistinct(
  source: RealtimeBloomDistinctBaseline,
  views: number,
) {
  if (
    !source ||
    source.encoding !== "bloom-double-hash-v1" ||
    !Number.isSafeInteger(views) ||
    views < 0
  )
    return null;
  const hasZeroField = source.zeroVisitSessions !== undefined;
  const fields = hasZeroField
    ? [
        source.visitors,
        source.singletonSessions,
        source.multiPageSessions,
        source.zeroVisitSessions!,
      ]
    : [source.visitors, source.singletonSessions, source.multiPageSessions];
  if (
    fields.some(
      (f) =>
        !f ||
        !Number.isSafeInteger(f.count) ||
        f.count < 0 ||
        typeof f.bits !== "string" ||
        f.bits.length !== Math.ceil(bloomByteLength(f.count) / 3) * 4,
    ) ||
    fields.reduce((sum, f) => sum + bloomByteLength(f.count), 0) >
      REALTIME_BLOOM_MAX_BYTES ||
    fields[1].count + 2 * fields[2].count > views
  )
    return null;
  const zeroCount = hasZeroField ? fields[3].count : 0;
  const totals = source.totals ?? {
    visitors: fields[0].count,
    sessions: fields[1].count + fields[2].count + zeroCount,
    bounces: fields[1].count,
    visitorFromMs: 0,
    sessionFromMs: 0,
  };
  if (
    ![
      totals.visitors,
      totals.sessions,
      totals.bounces,
      totals.visitorFromMs,
      totals.sessionFromMs,
    ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    totals.visitors < fields[0].count ||
    totals.bounces > views ||
    totals.bounces > totals.sessions ||
    totals.bounces < fields[1].count ||
    totals.sessions - totals.bounces < fields[2].count + zeroCount
  )
    return null;
  const decode = (f: RealtimeBloomMembership) => {
    try {
      let bytes: Uint8Array;
      if (typeof nativeByteEncoding.fromBase64 === "function") {
        bytes = nativeByteEncoding.fromBase64(f.bits);
      } else {
        const binary = atob(f.bits);
        bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      }
      if (
        bytes.length !== bloomByteLength(f.count) ||
        encodeIdentityBytes(bytes) !== f.bits
      )
        return null;
      let setBits = 0;
      // Fixed operations per byte, rather than a loop per populated bit.
      for (let i = 0; i < bytes.length; i++) {
        let n = bytes[i];
        n -= (n >>> 1) & 0x55;
        n = (n & 0x33) + ((n >>> 2) & 0x33);
        setBits += (n + (n >>> 4)) & 0x0f;
      }
      // Reject a clearly saturated or empty claimed nonempty filter.
      if (f.count > 0 && (setBits === 0 || setBits > bytes.length * 8 * 0.7))
        return null;
      return bytes;
    } catch {
      return null;
    }
  };
  const decoded = fields.map(decode);
  const [v, one, many] = decoded;
  const zero = hasZeroField ? decoded[3] : null;
  if (!v || !one || !many || (hasZeroField && !zero)) return null;
  return {
    visitorCount: totals.visitors,
    sessionCount: totals.sessions,
    bounces: totals.bounces,
    transitionLimit: fields[1].count,
    zeroTransitionLimit: zeroCount,
    approximate: true as const,
    hasVisitor: (id: string) => bloomAccess(v, id, false),
    // Prefer multi-page membership: a false positive may miss a bounce
    // transition, but cannot repeatedly subtract from the historical total.
    classifySession(id: string): "multi" | "single" | "zero" | null {
      if (!one.length && !many.length && !zero?.length) return null;
      const hashes = bloomHashes(id);
      if (bloomAccess(many, id, false, hashes)) return "multi";
      if (bloomAccess(one, id, false, hashes)) return "single";
      if (zero && bloomAccess(zero, id, false, hashes)) return "zero";
      return null;
    },
  };
}
export const REALTIME_BASELINE_TAIL_MAX_MS = 32 * 60_000;
export const REALTIME_BASELINE_SNAPSHOT_MAX_AGE_MS = 30_000;
export const REALTIME_BASELINE_SNAPSHOT_OVERLAP_MS = 60_000;

export type RealtimeEventKind = RealtimeEntityEventKind;
export type RealtimeEvent = RealtimeEntityEvent;
export type RealtimeVisit = RealtimeEntityVisit;
/** Explicit wire kinds take precedence over arbitrary custom event names.
 * Legacy snapshots without a kind keep the original name convention. */
export function resolveRealtimeEventKind(
  event: Pick<RealtimeEvent, "eventKind" | "eventType">,
): RealtimeEventKind {
  if (event.eventKind !== undefined) return event.eventKind;
  if (event.eventType === "visit" || event.eventType === "pageview")
    return "pageview";
  if (event.eventType === "__presence_leave") return "leave";
  if (event.eventType === "visibility") return "visibility";
  if (event.eventType === "identify") return "identify";
  return "custom_event";
}

/**
 * Internal P2 candidate, derived from the same D1 suffix rows as the
 * ordinary rollup overview. This is not a commit watermark or a proof
 * that all subsequent writes are observable by WebSocket.
 */
export type RealtimeViewsTrendBucket = readonly [
  startMs: number,
  endExclusiveMs: number,
  views: number,
];

export const REALTIME_LOW_CARDINALITY_FIELDS = [
  "country",
  "deviceType",
] as const;
export const REALTIME_LOW_CARDINALITY_MAX_KEYS = 512;
export const REALTIME_LOW_CARDINALITY_MAX_BYTES = 128 * 1024;
export type RealtimeLowCardinalityBaseline = Readonly<
  Record<
    (typeof REALTIME_LOW_CARDINALITY_FIELDS)[number],
    readonly (readonly [value: string, views: number])[]
  >
>;
/** Exact scalar history with membership only for buckets intersecting the
 * fixed realtime tail. Session membership is shared with the report. */
export const REALTIME_ACTIVE_TREND_MAX_BYTES = 64 * 1024;
export interface RealtimeActiveIdentityTrendBaseline {
  readonly counts: readonly (readonly [visitors: number, sessions: number])[];
  readonly active: readonly (readonly [
    bucket: number,
    membership: RealtimeBloomDistinctBaseline,
  ])[];
}
/** Historical bounce counts plus optional recent cold singleton attribution.
 * The exact identity trend already contains session-to-bucket attribution. */
export const REALTIME_BOUNCE_TREND_MAX_BYTES = 32 * 1024;
export interface RealtimeBounceTrendBaseline {
  readonly counts: readonly number[];
  readonly recentSingletons?: readonly (readonly [
    bucket: number,
    membership: RealtimeBloomDistinctBaseline,
  ])[];
}
export interface RealtimeViewsBaseline {
  readonly version: 1;
  readonly siteId: string;
  readonly fromMs: number;
  readonly tailFromMs: number;
  readonly endExclusiveMs: number;
  readonly capturedAtMs: number;
  readonly historicalViews: number;
  /** Optional same-query calendar buckets; counts are limited to the baseline window. */
  readonly trend?: readonly RealtimeViewsTrendBucket[];
  /** Optional calendar contract for local extension of the observed projection. */
  readonly trendCalendar?: {
    readonly interval: ZonedInterval;
    readonly timeZone: string;
  };
  /** Exact membership from the same overview accumulator, not a cardinality sketch. */
  readonly distinct?: RealtimeDistinctBaseline;
  readonly packedDistinct?: RealtimePackedDistinctBaseline;
  readonly bloomDistinct?: RealtimeBloomDistinctBaseline;
  readonly identityTrend?: RealtimeIdentityTrendBaseline;
  readonly activeIdentityTrend?: RealtimeActiveIdentityTrendBaseline;
  readonly bounceTrend?: RealtimeBounceTrendBaseline;
  readonly sessionPathSeed?: readonly SessionPathSeed[];
  readonly durationBaseline?: RealtimeDurationBaseline;
  /** Complete distributions of the captured SQL views, only when all counted visits have raw dimensions. */
  readonly dimensions?: RealtimeLowCardinalityBaseline;
  readonly persistedTail: readonly (readonly [
    visitId: string,
    startedAt: number,
  ])[];
}

export interface RealtimeSnapshotCoverage {
  fromMs: number;
  toMs: number;
  eventsComplete: boolean;
  visitsComplete: boolean;
  /** Strictly newer timestamps are covered by the retained compact prefix. */
  eventPrefixAfterMs?: number;
  /** Client rolling-window readiness, not a durable-data watermark. */
  presenceWindowComplete?: boolean;
  recentWindowComplete?: boolean;
  /** True only when the DO had no unflushed visit older than the safe baseline tail boundary. */
  pendingOlderVisitsComplete?: boolean;
  durationFinalizationsV1?: boolean;
}

export type RealtimeSnapshot = Omit<RealtimeEntitySnapshotData, "activeNow"> & {
  activeNow: number | null;
  coverage?: RealtimeSnapshotCoverage;
  points: RealtimeVisitorPoint[];
};

export interface RealtimeVisitorPoint {
  visitorId: string;
  eventAt: number;
  latitude: number;
  longitude: number;
  country: string;
}

/** Immutable logical event sequence; arrays remain structurally compatible. */
export interface RealtimeEventCollection {
  readonly length: number;
  slice(start: number, end?: number): RealtimeEvent[];
  find(predicate: (event: RealtimeEvent) => boolean): RealtimeEvent | undefined;
  forEach(callback: (event: RealtimeEvent) => void): void;
  /** Optional stable blocks for bounded, lazy projections. */
  forEachBlock?(callback: (block: readonly RealtimeEvent[]) => void): void;
}

export interface RealtimeRetentionCoverage {
  /** Newest timestamp omitted by the local fact budget, not a server watermark. */
  afterMs: number;
  presenceWindowComplete: boolean;
  recentWindowComplete: boolean;
}

export interface RealtimeChannelState {
  status: RealtimeConnectionState;
  hasConnected: boolean;
  activeNow: number;
  visitorsLast30m: number;
  viewsLast30m: number;
  snapshotActiveNow: number | null;
  snapshotCoverage?: RealtimeSnapshotCoverage;
  retentionCoverage?: RealtimeRetentionCoverage;
  events: RealtimeEvent[];
  eventCollection?: RealtimeEventCollection;
  points: RealtimeVisitorPoint[];
  visits: RealtimeVisit[];
}

export interface RealtimeBroadcastMessage {
  siteId: string;
  state: RealtimeChannelState;
}

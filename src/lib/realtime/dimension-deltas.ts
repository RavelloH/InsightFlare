import { classifyTrafficChannel } from "@/lib/analytics/traffic-channel-rules";
import type { RealtimeEvent } from "@/lib/realtime/types";

import {
  createSessionPathProjection,
  type SessionPathDeltas,
  type SessionPathSeed,
} from "./session-path-projection";

export const LIVE_ADDITIVE_DIMENSIONS = [
  "path",
  "query",
  "title",
  "hostname",
  "domain",
  "link",
  "channel",
  "browser",
  "osVersion",
  "deviceType",
  "language",
  "screenSize",
  "country",
  "region",
  "city",
  "continent",
  "timezone",
  "organization",
] as const;
export type LiveAdditiveDimension = (typeof LIVE_ADDITIVE_DIMENSIONS)[number];
export type DimensionDeltaRows = Readonly<
  Partial<Record<LiveAdditiveDimension, readonly (readonly [string, number])[]>>
>;
/** Per-value hot unique visitors and the subset absent from the report baseline.
 * The latter is conservative for complete historical membership, approximate
 * when the report only remembers recent identities. null means unavailable. */
export type DimensionVisitorRows = Readonly<
  Partial<
    Record<
      LiveAdditiveDimension,
      readonly (readonly [
        value: string,
        visitors: number,
        newToReport: number | null,
      ])[]
    >
  >
>;
export interface FixedGeoPoint {
  readonly latitude: number;
  readonly longitude: number;
  readonly country: string;
  readonly pointCount: number;
  readonly timestampMs: number;
}
export interface FixedDimensionDeltas {
  readonly fromMs: number;
  readonly rows: DimensionDeltaRows;
  readonly visitorRows?: DimensionVisitorRows;
  readonly points?: readonly FixedGeoPoint[];
  readonly sessionPaths?: SessionPathDeltas;
}
type Fact = Partial<RealtimeEvent> & { visitId: string };
const MAX_KEYS_PER_FIELD = 512;
const MAX_FIELD_BYTES = 32 * 1024;
const MAX_PENDING_BYTES = 512 * 1024;
const MAX_PENDING_FACTS = 5000;
const VISITOR_FILTER_BYTES = 16 * 1024;
const VISITOR_FILTER_BITS = VISITOR_FILTER_BYTES * 8;
const MAX_GEO_KEYS = 1024;
function mix(n: number) {
  n = Math.imul(n ^ (n >>> 16), 0x85ebca6b);
  n = Math.imul(n ^ (n >>> 13), 0xc2b2ae35);
  return (n ^ (n >>> 16)) >>> 0;
}
function hash(s: string) {
  let n = 2166136261;
  for (let i = 0; i < s.length; i++)
    n = Math.imul(n ^ s.charCodeAt(i), 16777619);
  return mix(n);
}
/** Fixed bitset per field. Hash the visitor once and the label once per key.
 * A saturated field loses only its visitor estimates, never its view totals. */
function createVisitorFilter() {
  const bits = new Uint8Array(VISITOR_FILTER_BYTES);
  let used = 0;
  return {
    insert(visitor: number, label: number) {
      const a = mix(visitor ^ label),
        step = mix(visitor + Math.imul(label, 0x9e3779b1)) | 1;
      let fresh = false;
      for (let i = 0; i < 5; i++) {
        const p = (a + Math.imul(i, step)) & (VISITOR_FILTER_BITS - 1);
        const mask = 1 << (p & 7),
          byte = p >>> 3;
        if (!(bits[byte] & mask)) {
          bits[byte] |= mask;
          used++;
          fresh = true;
        }
      }
      return used > VISITOR_FILTER_BITS / 2 ? null : fresh;
    },
  };
}
function geoPoint(f: Fact, at: number): FixedGeoPoint | undefined {
  const lat = f.latitude,
    lon = f.longitude;
  if (
    typeof lat !== "number" ||
    typeof lon !== "number" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180
  )
    return;
  // Match SQLite ROUND(x,3) at negative half ties.
  const round = (v: number) =>
    (Math.sign(v) * Math.round(Math.abs(v) * 1000)) / 1000 || 0;
  const country = clean(f.country);
  if (country.length > 16) return;
  return {
    latitude: round(lat),
    longitude: round(lon),
    country,
    pointCount: 1,
    timestampMs: at,
  };
}
export function fixedGeoPointKey(
  p: Pick<FixedGeoPoint, "latitude" | "longitude" | "country">,
) {
  return JSON.stringify([
    p.latitude,
    p.longitude,
    p.country.trim().toUpperCase(),
  ]);
}
const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");
export function additiveDimensionValues(f: Fact): readonly string[] {
  const country = clean(f.country),
    region = clean(f.region),
    code = clean(f.regionCode) || region,
    city = clean(f.city);
  const regionKey =
    country || region || code ? [country, code, region].join("::") : "";
  const cityKey =
    regionKey || city ? [country, code, region, city].join("::") : "";
  const width = f.screenWidth,
    height = f.screenHeight;
  const screen =
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0
      ? width + "x" + height
      : "";
  return [
    clean(f.pathname),
    clean(f.queryString),
    clean(f.title),
    clean(f.hostname),
    clean(f.referrerHost) || "__direct__",
    clean(f.referrerUrl),
    classifyTrafficChannel(f),
    clean(f.browser),
    [clean(f.os), clean(f.osVersion)].filter(Boolean).join(" "),
    clean(f.deviceType),
    clean(f.language),
    screen,
    country,
    regionKey,
    cityKey,
    clean(f.continent),
    clean(f.timezone),
    clean(f.organization),
  ];
}
/** Parent owns visit deduplication and only activates accepted facts once.
 * This projection deliberately excludes all visits before the frozen SQL cut.
 * Consumed facts are released; a high-cardinality tab cannot disable others. */
export function createFixedDimensionDeltas(fromMs: number) {
  const pending = new Map<
    string,
    {
      values: readonly string[];
      bytes: number;
      visitorHash?: number;
      sessionId?: string;
      point?: FixedGeoPoint;
    }
  >();
  const fields = LIVE_ADDITIVE_DIMENSIONS.map(() => ({
    counts: new Map<string, number>(),
    unique: new Map<string, { hash: number; all: number; novel: number }>(),
    filter: undefined as ReturnType<typeof createVisitorFilter> | undefined,
    visitorsValid: true,
    novelValid: true,
    visitorRows: undefined as DimensionVisitorRows[LiveAdditiveDimension],
    bytes: 0,
    valid: true,
    dirty: true,
    rows: undefined as readonly (readonly [string, number])[] | undefined,
  }));
  const points = new Map<string, FixedGeoPoint>();
  const sessionPaths = createSessionPathProjection(fromMs);
  let pointsValid = true,
    pointsDirty = false,
    pointRows: readonly FixedGeoPoint[] | undefined;
  let pendingBytes = 0,
    valid = true,
    cached: FixedDimensionDeltas | undefined,
    changed = false;
  const dispose = () => {
    valid = false;
    pending.clear();
    for (const field of fields) {
      field.counts.clear();
      field.unique.clear();
      field.filter = undefined;
      field.visitorRows = undefined;
      field.rows = undefined;
    }
    pendingBytes = 0;
    points.clear();
    sessionPaths.dispose();
    pointRows = undefined;
    cached = undefined;
  };
  return {
    capture(fact: Fact, at: number) {
      if (!valid || at < fromMs) return;
      if (pending.has(fact.visitId)) return;
      const values = additiveDimensionValues(fact);
      const bytes =
        2 *
          (fact.visitId.length +
            values.reduce((sum, v) => sum + v.length, 0) +
            (typeof fact.sessionId === "string" ? fact.sessionId.length : 0)) +
        values.length * 8 +
        96;
      if (
        pending.size >= MAX_PENDING_FACTS ||
        pendingBytes + bytes > MAX_PENDING_BYTES
      ) {
        dispose();
        return;
      }
      const visitor = clean(fact.visitorId);
      pending.set(fact.visitId, {
        values,
        bytes,
        visitorHash: visitor ? hash(visitor) : undefined,
        sessionId:
          typeof fact.sessionId === "string"
            ? fact.sessionId.trim()
            : undefined,
        point: geoPoint(fact, at),
      });
      pendingBytes += bytes;
    },
    installSessionPaths(seed: readonly SessionPathSeed[] | undefined) {
      sessionPaths.install(seed);
    },
    invalidateSessionPaths() {
      sessionPaths.dispose();
      changed = true;
    },
    activate(
      id: string,
      at: number,
      newToReport?: boolean,
      newSessionToReport?: boolean,
    ) {
      if (!valid || at < fromMs) return;
      const item = pending.get(id);
      if (!item) {
        dispose();
        return;
      }
      pending.delete(id);
      pendingBytes -= item.bytes;
      sessionPaths.observe(
        item.sessionId,
        id,
        at,
        item.values[0],
        newSessionToReport,
      );
      if (pointsValid && item.point) {
        const key = fixedGeoPointKey(item.point),
          previous = points.get(key);
        if (!previous && points.size >= MAX_GEO_KEYS) {
          pointsValid = false;
          points.clear();
          pointRows = undefined;
          changed = true;
        } else {
          points.set(
            key,
            previous
              ? {
                  ...previous,
                  pointCount: previous.pointCount + 1,
                  timestampMs: Math.max(
                    previous.timestampMs,
                    item.point.timestampMs,
                  ),
                }
              : item.point,
          );
          pointsDirty = true;
          changed = true;
        }
      }
      for (let i = 0; i < fields.length; i++) {
        const field = fields[i],
          value = item.values[i],
          name = LIVE_ADDITIVE_DIMENSIONS[i];
        if (!field.valid || (!value && name !== "link")) continue;
        const previous = field.counts.get(value);
        if (
          value.length > 512 ||
          (previous === undefined &&
            (field.counts.size >= MAX_KEYS_PER_FIELD ||
              field.bytes + value.length * 2 + 32 > MAX_FIELD_BYTES))
        ) {
          field.valid = false;
          field.counts.clear();
          field.unique.clear();
          field.filter = undefined;
          field.visitorRows = undefined;
          field.rows = undefined;
          changed = true;
          continue;
        }
        if (previous === undefined) field.bytes += value.length * 2 + 32;
        field.counts.set(value, (previous ?? 0) + 1);
        if (field.visitorsValid && item.visitorHash !== undefined) {
          let row = field.unique.get(value);
          if (!row) {
            row = { hash: hash(value), all: 0, novel: 0 };
            field.unique.set(value, row);
          }
          field.filter ??= createVisitorFilter();
          const fresh = field.filter.insert(item.visitorHash, row.hash);
          if (fresh === null) {
            field.visitorsValid = false;
            field.unique.clear();
            field.filter = undefined;
            field.visitorRows = undefined;
          } else {
            if (newToReport === undefined) field.novelValid = false;
            if (fresh) {
              row.all++;
              if (newToReport === true) row.novel++;
            }
          }
        }
        field.dirty = true;
        changed = true;
      }
    },
    read(): FixedDimensionDeltas | undefined {
      if (!valid) return undefined;
      const pathRows = sessionPaths.read();
      if (pathRows !== cached?.sessionPaths) changed = true;
      if (changed) {
        const rows: Partial<
          Record<LiveAdditiveDimension, readonly (readonly [string, number])[]>
        > = {};
        const visitorRows: Partial<
          Record<
            LiveAdditiveDimension,
            NonNullable<DimensionVisitorRows[LiveAdditiveDimension]>
          >
        > = {};
        for (let i = 0; i < fields.length; i++) {
          const field = fields[i];
          if (!field.valid) continue;
          if (field.dirty) {
            field.rows = [...field.counts];
            field.visitorRows = field.visitorsValid
              ? [...field.unique].map(
                  ([label, row]) =>
                    [
                      label,
                      row.all,
                      field.novelValid ? row.novel : null,
                    ] as const,
                )
              : undefined;
            field.dirty = false;
          }
          if (field.rows?.length)
            rows[LIVE_ADDITIVE_DIMENSIONS[i]] = field.rows;
          if (field.visitorRows?.length)
            visitorRows[LIVE_ADDITIVE_DIMENSIONS[i]] = field.visitorRows;
        }
        if (pointsValid && pointsDirty) {
          pointRows = [...points.values()];
          pointsDirty = false;
        }

        cached = {
          fromMs,
          rows,
          ...(Object.keys(visitorRows).length ? { visitorRows } : {}),
          ...(pointRows?.length ? { points: pointRows } : {}),
          ...(pathRows ? { sessionPaths: pathRows } : {}),
        };
        changed = false;
      }
      return cached;
    },
    dispose,
  };
}

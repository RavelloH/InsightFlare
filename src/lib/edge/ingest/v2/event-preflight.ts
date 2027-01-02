import {
  businessFingerprint,
  businessKey,
  businessKeyPath,
  systemEventRegistry,
} from "@insightflare/sdk-core/registry";

import type { DatabaseRuntime } from "@/lib/db";

import type { M3EventRecord } from "./writers/event-writer";
import type { PlannedEvent } from "./d1-planner";
import {
  classifyRevenueReplay,
  isRevenueSystemId,
  revenueEventId,
} from "./revenue-conflicts";

/**
 * Classifies planned M3 facts against D1 before their batch is committed.
 * One LogDO owns a site's stream (epoch-fenced), so no other writer can add
 * a fact for this site between this read and the commit; the writer's SQL
 * guards and UNIQUE indexes remain the database-level backstop.
 *
 * - duplicate: the same transport fact (site, eventId) or the same business
 *   fact (orderId / refundId with identical immutable attributes, under this or
 *   another eventId) already exists — acknowledge without a write, a new dirty
 *   hour or a revision.
 * - conflict: the identifier exists with different content — a permanent,
 *   deterministic rejection that is quarantined so it never stalls the WAL.
 *
 * Comparison is semantic (parsed JSON, order-insensitive objects), never raw
 * text: SQL-migrated history and JS-written facts serialize differently.
 */
export type EventConflict =
  "conflicting_event_id" | "conflicting_business_event";

export interface PreflightResult {
  duplicates: number[];
  conflicts: {
    seq: number;
    eventId: string;
    error: EventConflict;
    /** The purchase or refund it was rejected for, if it was one. */
    recordedEventId: string | null;
  }[];
}

export interface ExistingEventFact {
  event_id: string;
  event_name_id: number;
  name: string;
  occurred_at: number;
  sequence: number | null;
  source: string;
  visit_id: string | null;
  session_id: string | null;
  visitor_id: string | null;
  user_id: string | null;
  properties_json: string;
}

const CHUNK = 90;

export function jsonSemanticEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    return (
      left.length === right.length &&
      left.every((item, index) => jsonSemanticEqual(item, right[index]))
    );
  }
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  )
    return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) => Object.hasOwn(b, key) && jsonSemanticEqual(a[key], b[key]),
  );
}

export function sameTransportFact(
  row: ExistingEventFact,
  record: M3EventRecord,
): boolean {
  const system = record.systemId !== null;
  return (
    row.name === record.eventName &&
    row.event_name_id < 0 === system &&
    row.occurred_at === record.occurredAt &&
    row.sequence === record.sequence &&
    // Migrated history has no provable source; any live source may replay it.
    (row.source === record.source || row.source === "unknown") &&
    row.visit_id === record.visitId &&
    row.session_id === record.sessionId &&
    row.visitor_id === record.visitorId &&
    row.user_id === record.userId &&
    jsonSemanticEqual(
      JSON.parse(row.properties_json),
      JSON.parse(record.eventDataJson),
    )
  );
}

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let offset = 0; offset < items.length; offset += CHUNK)
    out.push(items.slice(offset, offset + CHUNK));
  return out;
}

export async function preflightEvents(
  db: DatabaseRuntime,
  sitePk: number,
  events: readonly PlannedEvent[],
): Promise<PreflightResult> {
  const result: PreflightResult = { duplicates: [], conflicts: [] };
  if (!events.length) return result;
  const existing = new Map<string, ExistingEventFact>();
  for (const chunk of chunks([
    ...new Set(events.map((e) => e.record.eventId)),
  ])) {
    const rows = await db.all<ExistingEventFact>({
      sql: `SELECT e.event_id, e.event_name_id, n.name, e.occurred_at, e.sequence, e.source,
          e.visit_id, e.session_id, e.visitor_id, e.user_id, e.properties_json
        FROM events e JOIN event_names n ON n.id = e.event_name_id
        WHERE e.site_pk = ? AND e.event_id IN (${chunk.map(() => "?").join(",")})`,
      bindings: [sitePk, ...chunk],
      tag: "ingest.m3.preflight.events",
    });
    for (const row of rows.results ?? []) existing.set(row.event_id, row);
  }

  // Business facts: (site, orderId) for purchases, (site, refundId) for refunds.
  const business = new Map<string, { fingerprint: string; eventId: string }>();
  const lookups: [number, string][] = systemEventRegistry.definitions.flatMap(
    (definition) => {
      const path = businessKeyPath(definition.id);
      return path === null ? [] : [[definition.id, path] as [number, string]];
    },
  );
  for (const [systemId, path] of lookups) {
    const keys = [
      ...new Set(
        events.flatMap(({ record }) => {
          if (record.systemId !== systemId || existing.has(record.eventId))
            return [];
          const key = businessKey(systemId, JSON.parse(record.eventDataJson));
          return key === null ? [] : [key];
        }),
      ),
    ];
    for (const chunk of chunks(keys)) {
      const rows = await db.all<{
        k: string;
        event_id: string;
        properties_json: string;
      }>({
        sql: `SELECT json_extract(properties_json, '${path}') AS k, event_id, properties_json
          FROM events WHERE site_pk = ? AND event_name_id = ?
            AND json_extract(properties_json, '${path}') IN (${chunk.map(() => "?").join(",")})`,
        bindings: [sitePk, systemId, ...chunk],
        tag: "ingest.m3.preflight.business",
      });
      for (const row of rows.results ?? []) {
        const fingerprint = businessFingerprint(
          systemId,
          JSON.parse(row.properties_json),
        );
        if (fingerprint !== null)
          business.set(`${systemId}\0${row.k}`, {
            fingerprint,
            eventId: row.event_id,
          });
      }
    }
  }

  for (const { seq, record } of events) {
    const row = existing.get(record.eventId);
    if (row) {
      const revenueReplay = classifyRevenueReplay({
        eventId: record.eventId,
        existingBusiness: isRevenueSystemId(row.event_name_id)
          ? businessFingerprint(
              row.event_name_id,
              JSON.parse(row.properties_json) as Record<string, unknown>,
            )
          : null,
        incomingSystemId: record.systemId,
        incomingPropertiesJson: record.eventDataJson,
      });
      if (revenueReplay.kind === "duplicate") result.duplicates.push(seq);
      else if (revenueReplay.kind === "conflict")
        result.conflicts.push({
          seq,
          eventId: record.eventId,
          error: "conflicting_event_id",
          recordedEventId: revenueReplay.recordedEventId,
        });
      else if (sameTransportFact(row, record)) result.duplicates.push(seq);
      else
        result.conflicts.push({
          seq,
          eventId: record.eventId,
          error: "conflicting_event_id",
          recordedEventId: revenueEventId(row.event_name_id, row.event_id),
        });
      continue;
    }
    if (record.systemId === null) continue;
    const properties = JSON.parse(record.eventDataJson) as Record<
      string,
      unknown
    >;
    const key = businessKey(record.systemId, properties);
    const fingerprint = businessFingerprint(record.systemId, properties);
    if (key === null || fingerprint === null) continue;
    const slot = `${record.systemId}\0${key}`;
    const known = business.get(slot);
    if (known === undefined) {
      // First occurrence in this plan becomes the business fact.
      business.set(slot, { fingerprint, eventId: record.eventId });
      continue;
    }
    if (known.fingerprint === fingerprint) result.duplicates.push(seq);
    else
      result.conflicts.push({
        seq,
        eventId: record.eventId,
        error: "conflicting_business_event",
        recordedEventId: known.eventId,
      });
  }
  return result;
}

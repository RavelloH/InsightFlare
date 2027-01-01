import { SYSTEM_EVENT_IDS } from "@insightflare/sdk-core/protocol";
import {
  businessFingerprint,
  businessKey,
  businessKeyPath,
  systemEventRegistry,
} from "@insightflare/sdk-core/registry";

import type { DatabaseRuntime } from "@/lib/db";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";

import type { M3EventRecord } from "./writers/event-writer";
import { DELETED_STREAM_EPOCH } from "./stream-receipt";

const SYSTEM_IDS: readonly number[] = [
  SYSTEM_EVENT_IDS["@purchase"],
  SYSTEM_EVENT_IDS["@refund"],
];

export function isRevenueSystemId(systemId: number | null): systemId is number {
  return systemId !== null && SYSTEM_IDS.includes(systemId);
}

export type RevenueReplayClassification =
  | { kind: "not_revenue" }
  | { kind: "duplicate" }
  | { kind: "conflict"; recordedEventId: string | null };

export interface RevenueReplayInput {
  readonly eventId: string;
  /** Business fingerprint of the existing fact, or null/undefined if non-revenue. */
  readonly existingBusiness: string | null | undefined;
  /** System ID of the incoming event, or null for custom events. */
  readonly incomingSystemId: number | null;
  /** Raw JSON properties of the incoming event. */
  readonly incomingPropertiesJson: string;
}

/**
 * Classifies an incoming event whose `eventId` already exists in hot LogDO
 * state or cold D1 storage. Only `@purchase` and `@refund` incoming events
 * produce revenue replay classifications; non-revenue incoming events return
 * `not_revenue` so no `revenue_conflicts` row is written for them.
 */
export function classifyRevenueReplay(
  input: RevenueReplayInput,
): RevenueReplayClassification {
  if (!isRevenueSystemId(input.incomingSystemId))
    return { kind: "not_revenue" };
  const incomingBusiness = businessFingerprint(
    input.incomingSystemId,
    JSON.parse(input.incomingPropertiesJson) as Record<string, unknown>,
  );
  const existingIsRevenue =
    input.existingBusiness !== null && input.existingBusiness !== undefined;
  if (
    existingIsRevenue &&
    incomingBusiness !== null &&
    input.existingBusiness === incomingBusiness
  )
    return { kind: "duplicate" };
  return {
    kind: "conflict",
    recordedEventId: existingIsRevenue ? input.eventId : null,
  };
}

export interface RejectedRevenueReport {
  readonly record: Pick<
    M3EventRecord,
    "systemId" | "eventDataJson" | "occurredAt"
  >;
  /** The purchase or refund it was rejected for, if it was one. */
  readonly recordedEventId: string | null;
}

export interface HotRevenueReplayCandidate {
  readonly eventId: string;
  readonly record: Pick<
    M3EventRecord,
    "systemId" | "eventDataJson" | "occurredAt"
  >;
  /** Classification produced against the local LogDO `EventState` entry. */
  readonly provisionalRecordedEventId: string | null;
  /**
   * Whether the local `EventState` entry has already passed the flush cursor
   * (which includes both inserted facts and skipped business-key duplicates),
   * is still provisional in the WAL/dependency queue, or was quarantined.
   */
  readonly localStatus: "flushed" | "provisional" | "quarantined";
}

const PREFLIGHT_CHUNK = 90;

function parseIncomingBusiness(
  systemId: number,
  eventDataJson: string,
): { key: string; fingerprint: string } | null {
  const properties = JSON.parse(eventDataJson) as Record<string, unknown>;
  const key = businessKey(systemId, properties);
  const fingerprint = businessFingerprint(systemId, properties);
  return key === null || fingerprint === null ? null : { key, fingerprint };
}

/**
 * Resolves candidate hot-window revenue conflicts against confirmed D1 facts.
 * Runs only on the conflict slow path (never on normal writes or identical hot
 * replays).
 *
 * 1. Batched lookup by `(site_pk, event_id)`: when a confirmed D1 row exists
 *    for `eventId`, classification is recomputed against that persisted fact
 *    via `classifyRevenueReplay`.
 * 2. Batched lookup by `(site_pk, event_name_id, orderId/refundId)` for
 *    candidates whose `eventId` is absent in D1 (e.g., flushed business-key
 *    duplicate aliases or quarantined business-key conflicts): matching
 *    fingerprints are omitted as duplicates; differing fingerprints are
 *    attributed to the confirmed D1 fact's `event_id`.
 * 3. When neither `eventId` nor business key exists in D1 yet, provisional
 *    WAL entries retain their local attribution while flushed/quarantined
 *    entries report `recordedEventId: null` so nonexistent IDs are never cited.
 */
export async function resolveHotRevenueConflicts(
  db: DatabaseRuntime,
  sitePk: number,
  candidates: readonly HotRevenueReplayCandidate[],
): Promise<RejectedRevenueReport[]> {
  if (!candidates.length) return [];

  const candidateIds = [
    ...new Set(candidates.map((candidate) => candidate.eventId)),
  ];
  const confirmedByEventId = new Map<
    string,
    { event_id: string; event_name_id: number; properties_json: string }
  >();
  for (
    let offset = 0;
    offset < candidateIds.length;
    offset += PREFLIGHT_CHUNK
  ) {
    const chunk = candidateIds.slice(offset, offset + PREFLIGHT_CHUNK);
    const rows = await db.all<{
      event_id: string;
      event_name_id: number;
      properties_json: string;
    }>({
      sql: `SELECT event_id, event_name_id, properties_json
        FROM events
        WHERE site_pk = ? AND event_id IN (${chunk.map(() => "?").join(",")})`,
      bindings: [sitePk, ...chunk],
      tag: "ingest.m3.revenue_conflict.preflight",
    });
    for (const row of rows.results ?? [])
      confirmedByEventId.set(row.event_id, row);
  }

  const parsedIncoming = candidates.map((candidate) =>
    confirmedByEventId.has(candidate.eventId) ||
    candidate.record.systemId === null
      ? null
      : parseIncomingBusiness(
          candidate.record.systemId,
          candidate.record.eventDataJson,
        ),
  );

  const confirmedByBusinessKey = new Map<
    string,
    { fingerprint: string; eventId: string }
  >();
  const businessLookups: [number, string][] =
    systemEventRegistry.definitions.flatMap((definition) => {
      const path = businessKeyPath(definition.id);
      return path === null ? [] : [[definition.id, path] as [number, string]];
    });
  for (const [systemId, path] of businessLookups) {
    const keys = [
      ...new Set(
        candidates.flatMap((candidate, index) => {
          const parsed = parsedIncoming[index];
          return candidate.record.systemId === systemId && parsed !== null
            ? [parsed.key]
            : [];
        }),
      ),
    ];
    for (let offset = 0; offset < keys.length; offset += PREFLIGHT_CHUNK) {
      const chunk = keys.slice(offset, offset + PREFLIGHT_CHUNK);
      const rows = await db.all<{
        k: string;
        event_id: string;
        properties_json: string;
      }>({
        sql: `SELECT json_extract(properties_json, '${path}') AS k, event_id, properties_json
          FROM events
          WHERE site_pk = ? AND event_name_id = ?
            AND json_extract(properties_json, '${path}') IN (${chunk.map(() => "?").join(",")})`,
        bindings: [sitePk, systemId, ...chunk],
        tag: "ingest.m3.revenue_conflict.preflight.business",
      });
      for (const row of rows.results ?? []) {
        const fingerprint = businessFingerprint(
          systemId,
          JSON.parse(row.properties_json) as Record<string, unknown>,
        );
        if (fingerprint !== null) {
          confirmedByBusinessKey.set(`${systemId}\0${row.k}`, {
            fingerprint,
            eventId: row.event_id,
          });
        }
      }
    }
  }

  const resolved: RejectedRevenueReport[] = [];
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index];
    const existing = confirmedByEventId.get(candidate.eventId);
    if (existing) {
      const replay = classifyRevenueReplay({
        eventId: candidate.eventId,
        existingBusiness: isRevenueSystemId(existing.event_name_id)
          ? businessFingerprint(
              existing.event_name_id,
              JSON.parse(existing.properties_json) as Record<string, unknown>,
            )
          : null,
        incomingSystemId: candidate.record.systemId,
        incomingPropertiesJson: candidate.record.eventDataJson,
      });
      if (replay.kind === "conflict") {
        resolved.push({
          record: candidate.record,
          recordedEventId: replay.recordedEventId,
        });
      }
      continue;
    }

    const incomingBusiness = parsedIncoming[index];
    if (incomingBusiness && candidate.record.systemId !== null) {
      const existingBusiness = confirmedByBusinessKey.get(
        `${candidate.record.systemId}\0${incomingBusiness.key}`,
      );
      if (existingBusiness) {
        if (existingBusiness.fingerprint !== incomingBusiness.fingerprint) {
          resolved.push({
            record: candidate.record,
            recordedEventId: existingBusiness.eventId,
          });
        }
        continue;
      }
    }

    resolved.push({
      record: candidate.record,
      recordedEventId:
        candidate.localStatus === "provisional"
          ? candidate.provisionalRecordedEventId
          : null,
    });
  }
  return resolved;
}

/**
 * Keeps what the revenue page shows of rejected purchases and refunds. Call it
 * before quarantining them. A failure only loses this note: it must never stall
 * the stream of the site.
 */
export async function noteRevenueConflicts(
  db: DatabaseRuntime,
  sitePk: number,
  rejected: readonly RejectedRevenueReport[],
): Promise<void> {
  const statements = rejected.flatMap(({ record, recordedEventId }) => {
    if (record.systemId === null || !SYSTEM_IDS.includes(record.systemId))
      return [];
    const { orderId, refundId, currency, amountMinor } = JSON.parse(
      record.eventDataJson,
    ) as {
      orderId: string;
      refundId?: unknown;
      currency: string;
      amountMinor: number;
    };
    return [
      {
        sql: `INSERT INTO revenue_conflicts
            (site_pk, event_name_id, order_id, refund_id, currency, amount_minor, occurred_at, recorded_event_id)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS
            (SELECT 1 FROM ingest_streams WHERE site_pk = ? AND epoch = ?)
          ON CONFLICT (site_pk, order_id, event_name_id, refund_id, currency, amount_minor)
          DO UPDATE SET occurred_at = max(occurred_at, excluded.occurred_at),
            recorded_event_id = coalesce(recorded_event_id, excluded.recorded_event_id)`,
        bindings: [
          sitePk,
          record.systemId,
          orderId,
          // A purchase may carry any property of this name.
          record.systemId === SYSTEM_EVENT_IDS["@refund"]
            ? String(refundId)
            : "",
          currency,
          amountMinor,
          record.occurredAt,
          recordedEventId,
          sitePk,
          DELETED_STREAM_EPOCH,
        ],
        tag: "ingest.m3.revenue_conflict",
      },
    ];
  });
  if (!statements.length) return;
  try {
    await db.batch(statements);
  } catch {
    currentInvocationLogger()?.warn("do.logdo.revenue_conflict_not_noted", {
      conflicts: statements.length,
    });
  }
}

/** The ID of an existing fact that a rejected report can be compared with. */
export function revenueEventId(
  systemId: number,
  eventId: string,
): string | null {
  return SYSTEM_IDS.includes(systemId) ? eventId : null;
}

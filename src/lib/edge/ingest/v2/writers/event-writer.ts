import type { DatabaseStatement } from "@/lib/db";
import { expandCustomEventDataJson } from "@/lib/edge/ingest/custom-event-json";
import { type EventRecord, isEventRecordV4 } from "@/lib/edge/ingest/v2/lines";
import { EVENT_IDENTIFIER_LIMITS } from "@/lib/events/protocol";
import { systemEventRegistry } from "@/lib/events/registry";

/** One canonical M3 fact, independent of the WAL version it came from. */
export interface M3EventRecord {
  eventId: string;
  eventName: string;
  /** Negative system id only for an authorized system fact. */
  systemId: number | null;
  ordinaryReplayProof?: string;
  /** Canonical JSON object text. */
  eventDataJson: string;
  nodeCount: number;
  payloadBytes: number;
  occurredAt: number;
  receivedAt: number;
  sequence: number | null;
  source: "browser" | "server" | "internal";
  visitId: string | null;
  sessionId: string | null;
  visitorId: string | null;
  userId: string | null;
}

export type M3RecordConversion =
  { ok: true; record: M3EventRecord } | { ok: false; error: string };

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Map a WAL event to its M3 fact. A pre-M3 record is always a browser,
 * Visit-linked event: its event-time userId snapshot is not persisted (the
 * Visit's current identity is authoritative), sequence 0 means "absent", and
 * a historical "@" name remains an ordinary site event.
 */
export function m3RecordFromWal(record: EventRecord): M3RecordConversion {
  if (isEventRecordV4(record)) {
    return {
      ok: true,
      record: {
        eventId: record.eventId,
        eventName: record.eventName,
        systemId: record.systemId,
        ...(record.ordinaryReplayProof
          ? { ordinaryReplayProof: record.ordinaryReplayProof }
          : {}),
        eventDataJson: record.eventDataJson,
        nodeCount: record.nodeCount,
        payloadBytes: record.payloadBytes,
        occurredAt: record.occurredAt,
        receivedAt: record.receivedAt,
        sequence: record.sequence,
        source: record.source,
        visitId: record.visitId,
        sessionId: record.sessionId,
        visitorId: record.visitorId,
        userId: record.userId,
      },
    };
  }
  const expanded = expandCustomEventDataJson(record.eventDataJson);
  if (!expanded.ok) return { ok: false, error: expanded.error };
  return {
    ok: true,
    record: {
      eventId: record.eventId,
      eventName: record.eventName,
      systemId: null,
      eventDataJson: expanded.data.json,
      nodeCount: expanded.data.nodes.length,
      payloadBytes: utf8Bytes(expanded.data.json),
      occurredAt: record.occurredAt,
      receivedAt: record.receivedAt,
      sequence: record.sequence === 0 ? null : record.sequence,
      source: "browser",
      visitId: record.visitId,
      sessionId: null,
      visitorId: null,
      userId: null,
    },
  };
}

function validIdentifier(value: string | null, max: number): boolean {
  return value === null || (value.length >= 1 && value.length <= max);
}

/** Structural guard; payload contracts are validated at the ingestion edge. */
export function assertM3Record(record: M3EventRecord): void {
  const limits = EVENT_IDENTIFIER_LIMITS;
  if (
    (record.ordinaryReplayProof !== undefined &&
      (!/^[a-f0-9]{64}$/.test(record.ordinaryReplayProof) ||
        record.systemId !== null ||
        record.source !== "browser" ||
        record.visitId === null ||
        /^[#@]/.test(record.eventName))) ||
    !record.eventId ||
    !validIdentifier(record.eventId, limits.eventId) ||
    !record.eventName ||
    !validIdentifier(record.eventName, limits.name) ||
    !Number.isSafeInteger(record.occurredAt) ||
    record.occurredAt <= 0 ||
    !Number.isSafeInteger(record.receivedAt) ||
    record.receivedAt <= 0 ||
    (record.sequence !== null && !Number.isSafeInteger(record.sequence)) ||
    !Number.isSafeInteger(record.nodeCount) ||
    record.nodeCount < 1 ||
    !Number.isSafeInteger(record.payloadBytes) ||
    record.payloadBytes < 2 ||
    !["browser", "server", "internal"].includes(record.source) ||
    !validIdentifier(record.visitId, limits.visitId) ||
    !validIdentifier(record.sessionId, limits.sessionId) ||
    !validIdentifier(record.visitorId, limits.visitorId) ||
    !validIdentifier(record.userId, limits.userId) ||
    (record.visitId !== null &&
      (record.sessionId !== null ||
        record.visitorId !== null ||
        record.userId !== null))
  )
    throw new Error("invalid_m3_event");
  if (record.systemId === null) return;
  const definition = systemEventRegistry.byIdentity(record.systemId);
  if (
    definition?.name !== record.eventName ||
    record.source === "internal" ||
    !definition.allowedSources.includes(record.source)
  )
    throw new Error("unauthorized_system_event");
}

export const M3_BATCH_ROWS = 64;
export const M3_BATCH_PAYLOAD_BYTES = 64 * 1024;
const FACTS_PER_STATEMENT = 7;
const NAMES_PER_STATEMENT = 33;

/** Statement count of planBatch for `facts` distinct facts and `names` names. */
export function m3BatchStatements(facts: number, names: number): number {
  if (facts === 0) return 0;
  const chunks = Math.ceil(facts / FACTS_PER_STATEMENT);
  return Math.ceil(names / NAMES_PER_STATEMENT) + chunks * 2 + 2;
}

/**
 * Plans bounded M3 fact inserts. The caller executes every statement in the
 * same fenced D1 batch as its stream receipt and excludes facts already
 * proven present (transport or business duplicates) before planning, so the
 * guards below only fire on a genuine race and abort the whole batch.
 */
export class M3EventWriter {
  readonly name = "m3";
  readonly version = 4;

  planBatch(
    records: readonly M3EventRecord[],
    context: { sitePk: number; returningEventIds?: ReadonlySet<string> },
  ): readonly DatabaseStatement[] {
    const { sitePk } = context;
    if (!Number.isSafeInteger(sitePk) || sitePk <= 0)
      throw new Error("invalid_m3_site");
    if (records.length > M3_BATCH_ROWS) throw new Error("m3_batch_row_budget");
    if (!records.length) return [];
    const unique = new Map<string, M3EventRecord>();
    let bytes = 0;
    for (const record of records) {
      assertM3Record(record);
      bytes += record.payloadBytes;
      if (bytes > M3_BATCH_PAYLOAD_BYTES)
        throw new Error("m3_batch_payload_budget");
      const previous = unique.get(record.eventId);
      if (previous) {
        if (
          previous.eventName !== record.eventName ||
          previous.systemId !== record.systemId ||
          previous.ordinaryReplayProof !== record.ordinaryReplayProof ||
          previous.occurredAt !== record.occurredAt ||
          previous.sequence !== record.sequence ||
          previous.source !== record.source ||
          previous.visitId !== record.visitId ||
          previous.sessionId !== record.sessionId ||
          previous.visitorId !== record.visitorId ||
          previous.userId !== record.userId ||
          previous.eventDataJson !== record.eventDataJson
        )
          throw new Error("conflicting_event_id");
        continue;
      }
      unique.set(record.eventId, record);
    }
    const facts = [...unique.values()];
    const names = new Map<string, number>();
    for (const record of facts) {
      if (record.systemId === null && !names.has(record.eventName))
        names.set(record.eventName, Math.floor(record.receivedAt / 1000));
    }
    const statements: DatabaseStatement[] = [];
    const nameRows = [...names];
    for (
      let offset = 0;
      offset < nameRows.length;
      offset += NAMES_PER_STATEMENT
    ) {
      const chunk = nameRows.slice(offset, offset + NAMES_PER_STATEMENT);
      statements.push({
        sql: `WITH incoming(site,name,created) AS (VALUES ${chunk.map(() => "(?,?,?)").join(",")})
          INSERT INTO event_names(site_pk,name,created_at)
          SELECT i.site,i.name,i.created FROM incoming i
          WHERE NOT EXISTS (SELECT 1 FROM event_names n WHERE n.owner_scope=i.site AND n.name=i.name)
          ON CONFLICT(owner_scope,name) DO NOTHING`,
        bindings: chunk.flatMap(([name, created]) => [sitePk, name, created]),
        tag: "ingest.m3.name",
      });
    }
    // 14 per row + site; proof-bearing chunks use one extra group JSON
    // binding (exactly 100 at seven rows), no extra query/statement.
    const proofValue = "(SELECT proof FROM approved_inputs WHERE eid=i.eid)";
    type ProofChunk = {
      cte: string;
      bindings: (string | number | null)[];
      withProof: boolean;
      returning: boolean;
    };
    const chunks: ProofChunk[] = [];
    for (let offset = 0; offset < facts.length; offset += FACTS_PER_STATEMENT) {
      const chunk = facts.slice(offset, offset + FACTS_PER_STATEMENT);
      const proofs = chunk.flatMap((r) =>
        r.ordinaryReplayProof ? [[r.eventId, r.ordinaryReplayProof]] : [],
      );
      const withProof = proofs.length > 0;
      chunks.push({
        withProof,
        returning: chunk.some((r) => context.returningEventIds?.has(r.eventId)),
        cte: `WITH incoming(eid,owner,name,t,received,seq,source,visit,session,visitor,uid,p,nodes,bytes) AS
          (VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").join(",")})
          ${
            withProof
              ? `, approved_inputs AS (
            SELECT json_extract(value,'$[0]') eid,unhex(json_extract(value,'$[1]')) proof FROM json_each(?)
          )`
              : ""
          }`,
        bindings: [
          ...chunk.flatMap((r) => [
            r.eventId,
            r.systemId === null ? sitePk : 0,
            r.eventName,
            r.occurredAt,
            r.receivedAt,
            r.sequence,
            r.source,
            r.visitId,
            r.sessionId,
            r.visitorId,
            r.userId,
            r.eventDataJson,
            r.nodeCount,
            r.payloadBytes,
          ]),
          ...(withProof ? [JSON.stringify(proofs)] : []),
        ],
      });
    }
    for (const { cte, bindings, withProof } of chunks) {
      statements.push({
        sql: `${cte}
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM incoming i JOIN events e ON e.site_pk=? AND e.event_id=i.eid
            LEFT JOIN event_names n ON n.owner_scope=i.owner AND n.name=i.name
            WHERE NOT (e.event_name_id IS n.id AND e.occurred_at IS i.t AND e.sequence IS i.seq
            AND e.source IS i.source AND e.visit_id IS i.visit AND e.session_id IS i.session
            AND e.visitor_id IS i.visitor AND e.user_id IS i.uid AND e.properties_json IS i.p
            ${withProof ? `AND (e.ordinary_replay_proof IS NULL OR ${proofValue} IS NULL OR e.ordinary_replay_proof = ${proofValue})` : ""})
          ) THEN json('conflicting_event_id') ELSE 1 END`,
        bindings: [...bindings, sitePk],
        tag: "ingest.m3.conflict_guard",
      });
    }
    // Expand compact IDs/hours, not event payloads. Before insertion, distinguish replay.
    const candidates = JSON.stringify(
      facts.map((r) => [r.eventId, Math.floor(r.occurredAt / 3_600_000)]),
    );
    statements.push(
      {
        sql: `INSERT INTO event_dirty_hours(site_pk,hour_bucket)
        SELECT DISTINCT s.site_pk,json_extract(j.value,'$[1]')
        FROM event_hourly_aggregation_state s CROSS JOIN json_each(?) j
        WHERE s.site_pk=? AND s.aggregated_until_hour>=json_extract(j.value,'$[1]')
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.site_pk=s.site_pk AND e.event_id=json_extract(j.value,'$[0]'))
        ON CONFLICT(site_pk,hour_bucket) DO NOTHING`,
        bindings: [candidates, sitePk],
        tag: "ingest.m3.dirty",
      },
      {
        sql: `UPDATE event_hourly_aggregation_state SET fact_revision=fact_revision+1,step=0,
        cursor_occurred_at=NULL,cursor_event_pk=NULL,checkpoint_json='{}',phase='compute'
        WHERE site_pk=? AND claim_token IS NOT NULL AND EXISTS (
          SELECT 1 FROM json_each(?) j WHERE claim_hour=json_extract(j.value,'$[1]')
          AND NOT EXISTS (SELECT 1 FROM events e WHERE e.site_pk=event_hourly_aggregation_state.site_pk
          AND e.event_id=json_extract(j.value,'$[0]')))`,
        bindings: [sitePk, candidates],
        tag: "ingest.m3.invalidate_claim",
      },
    );
    for (const { cte, bindings, withProof, returning } of chunks) {
      statements.push({
        sql: `${cte}
          INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,sequence,source,
          visit_id,session_id,visitor_id,user_id,properties_json,node_count,payload_bytes${withProof ? ",ordinary_replay_proof" : ""})
          SELECT ?,i.eid,(SELECT id FROM event_names WHERE owner_scope=i.owner AND name=i.name),
          i.t,i.received,i.seq,i.source,i.visit,i.session,i.visitor,i.uid,i.p,i.nodes,i.bytes${withProof ? ", " + proofValue : ""}
          FROM incoming i WHERE 1 ON CONFLICT(site_pk,event_id) DO NOTHING
          ${returning ? "RETURNING event_id" : ""}`,
        bindings: [...bindings, sitePk],
        tag: returning ? "ingest.m3.insert.returning" : "ingest.m3.insert",
      });
    }
    return statements;
  }
}

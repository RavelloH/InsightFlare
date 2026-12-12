import type { DatabaseStatement } from "@/lib/db";
import {
  CUSTOM_EVENT_DATA_MAX_ARRAY_LENGTH,
  CUSTOM_EVENT_DATA_MAX_DEPTH,
  CUSTOM_EVENT_DATA_MAX_JSON_LENGTH,
  CUSTOM_EVENT_DATA_MAX_KEY_LENGTH,
  CUSTOM_EVENT_DATA_MAX_NODES,
  CUSTOM_EVENT_DATA_MAX_STRING_LENGTH,
  CUSTOM_EVENT_DATA_MAX_VALUES,
  expandCustomEventDataJson,
  type ExpandedCustomEventData,
} from "@/lib/edge/ingest/custom-event-json";
import { prepareAtomicCustomEventStatements } from "@/lib/edge/ingest/legacy-event-statement-builder";
import type { LegacyEventRecord } from "@/lib/edge/ingest/v2/lines";

export interface EventWriterContext {
  sitePk: number;
  expanded: ExpandedCustomEventData;
}

export interface EventWriter {
  readonly name: string;
  readonly version: number;
  readonly requiresParentVisit: boolean;
  estimate(record: LegacyEventRecord): number;
  plan(
    record: LegacyEventRecord,
    context: EventWriterContext,
  ): readonly DatabaseStatement[];
  classifyZeroChanges(input: {
    parentExists: boolean;
    eventExists: boolean;
  }): "waiting_for_visit" | "duplicate" | "unexpected";
}

/** Keeps the existing structured custom event tables and statement builder. */
export class LegacyEventWriter implements EventWriter {
  readonly name = "legacy";
  readonly version = 1;
  readonly requiresParentVisit = true;

  estimate(record: LegacyEventRecord): number {
    const expanded = expandCustomEventDataJson(record.eventDataJson);
    if (!expanded.ok) throw new Error(expanded.error);
    return (
      3 +
      expanded.data.keys.length +
      expanded.data.paths.length +
      expanded.data.nodes.length +
      expanded.data.values.length
    );
  }

  plan(
    record: LegacyEventRecord,
    context: EventWriterContext,
  ): readonly DatabaseStatement[] {
    return prepareAtomicCustomEventStatements(
      {
        ...record,
        createdAt: Math.floor(record.receivedAt / 1000),
      },
      context.expanded,
      context.sitePk,
    );
  }

  classifyZeroChanges(input: {
    parentExists: boolean;
    eventExists: boolean;
  }): "waiting_for_visit" | "duplicate" | "unexpected" {
    if (input.eventExists) return "duplicate";
    if (!input.parentExists) return "waiting_for_visit";
    return "unexpected";
  }
}

/** M3 facts are independent of the legacy WAL record and parent Visit. */
export interface M3EventRecord {
  eventId: string;
  eventName: string;
  eventDataJson: string;
  occurredAt: number;
  receivedAt: number;
  sequence: number | null;
  source: "browser" | "server" | "internal";
  visitId: string | null;
  sessionId: string | null;
  visitorId: string | null;
  userId: string | null;
}

export interface M3EventWriterContext {
  sitePk: number;
  /** Granted by trusted server-side authorization, never the event payload. */
  systemEventAuthorized?: boolean;
}

interface M3Payload {
  json: string;
  nodeCount: number;
  payloadBytes: number;
}

const M3_SYSTEM_NAMES = new Map<string, number>([
  ["@purchase", -1],
  ["@refund", -2],
]);

function validateM3Identifier(value: string | null, max: number): boolean {
  return (
    value === null ||
    (typeof value === "string" && value.length >= 1 && value.length <= max)
  );
}

/** Retain existing ingestion limits while avoiding legacy Node/Value expansion. */
function normalizeM3Payload(raw: string): M3Payload {
  if (raw.length > CUSTOM_EVENT_DATA_MAX_JSON_LENGTH)
    throw new Error("event_payload_too_large");
  const root: unknown = JSON.parse(raw);
  if (root === null || typeof root !== "object" || Array.isArray(root))
    throw new Error("event_payload_not_object");
  let nodeCount = 0;
  let values = 0;
  function encode(value: unknown, depth: number): string {
    if (
      ++nodeCount > CUSTOM_EVENT_DATA_MAX_NODES ||
      depth > CUSTOM_EVENT_DATA_MAX_DEPTH
    )
      throw new Error("event_payload_complexity");
    if (Array.isArray(value)) {
      if (value.length > CUSTOM_EVENT_DATA_MAX_ARRAY_LENGTH)
        throw new Error("event_payload_array");
      return "[" + value.map((item) => encode(item, depth + 1)).join(",") + "]";
    }
    if (value !== null && typeof value === "object") {
      const object = value as Record<string, unknown>;
      return (
        "{" +
        Object.keys(object)
          .sort()
          .map((key) => {
            if (key.length > CUSTOM_EVENT_DATA_MAX_KEY_LENGTH)
              throw new Error("event_payload_key");
            return JSON.stringify(key) + ":" + encode(object[key], depth + 1);
          })
          .join(",") +
        "}"
      );
    }
    if (++values > CUSTOM_EVENT_DATA_MAX_VALUES)
      throw new Error("event_payload_values");
    if (typeof value === "number" && !Number.isFinite(value))
      throw new Error("event_payload_number");
    if (
      typeof value === "string" &&
      value.length > CUSTOM_EVENT_DATA_MAX_STRING_LENGTH
    )
      throw new Error("event_payload_string");
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    )
      return JSON.stringify(value);
    throw new Error("event_payload_value");
  }
  const json = encode(root, 0);
  if (json.length > CUSTOM_EVENT_DATA_MAX_JSON_LENGTH)
    throw new Error("event_payload_too_large");
  return {
    json,
    nodeCount,
    payloadBytes: new TextEncoder().encode(json).byteLength,
  };
}

/** Standalone statement planner. The caller MUST execute all statements in one
 * fenced transaction with the stream receipt; not yet selected by the WAL engine. */
export class M3EventWriter {
  readonly name = "m3";
  readonly version = 4;
  readonly requiresParentVisit = false;

  private prepare(record: M3EventRecord, context: M3EventWriterContext) {
    const { sitePk } = context;
    if (
      !Number.isSafeInteger(sitePk) ||
      sitePk <= 0 ||
      !validateM3Identifier(record.eventId, 128) ||
      !record.eventId ||
      !validateM3Identifier(record.eventName, 120) ||
      !record.eventName ||
      !Number.isSafeInteger(record.occurredAt) ||
      record.occurredAt <= 0 ||
      !Number.isSafeInteger(record.receivedAt) ||
      record.receivedAt <= 0 ||
      (record.sequence !== null && !Number.isSafeInteger(record.sequence)) ||
      !["browser", "server", "internal"].includes(record.source) ||
      !validateM3Identifier(record.visitId, 128) ||
      !validateM3Identifier(record.sessionId, 128) ||
      !validateM3Identifier(record.visitorId, 128) ||
      !validateM3Identifier(record.userId, 255) ||
      (record.visitId !== null &&
        (record.sessionId !== null ||
          record.visitorId !== null ||
          record.userId !== null))
    ) {
      throw new Error("invalid_m3_event");
    }
    const system = record.eventName.startsWith("@");
    const systemId = M3_SYSTEM_NAMES.get(record.eventName);
    if (
      system &&
      (!systemId ||
        !context.systemEventAuthorized ||
        record.source === "browser")
    )
      throw new Error("unauthorized_system_event");
    const payload = normalizeM3Payload(record.eventDataJson);
    if (system) {
      const value = JSON.parse(payload.json) as Record<string, unknown>;
      if (
        typeof value.orderId !== "string" ||
        !value.orderId ||
        typeof value.currency !== "string" ||
        !/^[A-Z]{3}$/.test(value.currency) ||
        typeof value.amountMinor !== "number" ||
        !Number.isSafeInteger(value.amountMinor) ||
        value.amountMinor < 0
      ) {
        throw new Error("invalid_system_event_payload");
      }
    }

    return { record, payload, owner: system ? 0 : sitePk };
  }

  /** The caller splits the WAL into bounded groups before planning. */
  planBatch(
    records: readonly M3EventRecord[],
    context: M3EventWriterContext,
  ): readonly DatabaseStatement[] {
    const { sitePk } = context;
    if (records.length > 64) throw new Error("m3_batch_row_budget");
    if (!records.length) return [];
    const unique = new Map<string, ReturnType<M3EventWriter["prepare"]>>();
    let bytes = 0;
    for (const record of records) {
      const prepared = this.prepare(record, context);
      bytes += prepared.payload.payloadBytes;
      if (bytes > 64 * 1024) throw new Error("m3_batch_payload_budget");
      const previous = unique.get(record.eventId);
      if (previous) {
        const p = previous.record;
        if (
          p.eventName !== record.eventName ||
          p.occurredAt !== record.occurredAt ||
          p.sequence !== record.sequence ||
          p.source !== record.source ||
          p.visitId !== record.visitId ||
          p.sessionId !== record.sessionId ||
          p.visitorId !== record.visitorId ||
          p.userId !== record.userId ||
          previous.payload.json !== prepared.payload.json
        )
          throw new Error("conflicting_event_id");
        continue;
      }
      unique.set(record.eventId, prepared);
    }
    const facts = [...unique.values()];
    const names = new Map<string, number>();
    for (const { record, owner } of facts) {
      if (owner !== 0 && !names.has(record.eventName))
        names.set(record.eventName, Math.floor(record.receivedAt / 1000));
    }
    const statements: DatabaseStatement[] = [];
    const nameRows = [...names];
    for (let offset = 0; offset < nameRows.length; offset += 33) {
      const chunk = nameRows.slice(offset, offset + 33);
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
    // 14 parameters per fact plus one for site = at most 99.
    const chunks: { cte: string; bindings: (string | number | null)[] }[] = [];
    for (let offset = 0; offset < facts.length; offset += 7) {
      const chunk = facts.slice(offset, offset + 7);
      chunks.push({
        cte: `WITH incoming(eid,owner,name,t,received,seq,source,visit,session,visitor,uid,p,nodes,bytes) AS
          (VALUES ${chunk.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").join(",")})`,
        bindings: chunk.flatMap(({ record: r, owner, payload: p }) => [
          r.eventId,
          owner,
          r.eventName,
          r.occurredAt,
          r.receivedAt,
          r.sequence,
          r.source,
          r.visitId,
          r.sessionId,
          r.visitorId,
          r.userId,
          p.json,
          p.nodeCount,
          p.payloadBytes,
        ]),
      });
    }
    for (const { cte, bindings } of chunks) {
      statements.push({
        sql: `${cte}
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM incoming i JOIN events e ON e.site_pk=? AND e.event_id=i.eid
            LEFT JOIN event_names n ON n.owner_scope=i.owner AND n.name=i.name
            WHERE NOT (e.event_name_id IS n.id AND e.occurred_at IS i.t AND e.sequence IS i.seq
            AND e.source IS i.source AND e.visit_id IS i.visit AND e.session_id IS i.session
            AND e.visitor_id IS i.visitor AND e.user_id IS i.uid AND e.properties_json IS i.p)
          ) THEN json('conflicting_event_id') ELSE 1 END`,
        bindings: [...bindings, sitePk],
        tag: "ingest.m3.conflict_guard",
      });
    }
    // Expand compact IDs/hours, not event payloads. Before insertion, distinguish replay.
    const candidates = JSON.stringify(
      facts.map(({ record: r }) => [
        r.eventId,
        Math.floor(r.occurredAt / 3_600_000),
      ]),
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
    for (const { cte, bindings } of chunks) {
      statements.push({
        sql: `${cte}
          INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,sequence,source,
          visit_id,session_id,visitor_id,user_id,properties_json,node_count,payload_bytes)
          SELECT ?,i.eid,(SELECT id FROM event_names WHERE owner_scope=i.owner AND name=i.name),
          i.t,i.received,i.seq,i.source,i.visit,i.session,i.visitor,i.uid,i.p,i.nodes,i.bytes
          FROM incoming i WHERE 1 ON CONFLICT(site_pk,event_id) DO NOTHING`,
        bindings: [...bindings, sitePk],
        tag: "ingest.m3.insert",
      });
    }
    return statements;
  }
  plan(
    record: M3EventRecord,
    context: M3EventWriterContext,
  ): readonly DatabaseStatement[] {
    return this.planBatch([record], context);
  }
}

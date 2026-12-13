import { createDatabaseRuntime } from "@/lib/db";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";

interface CustomEventRow {
  eventId: string;
  siteId: string;
  visitId: string | null;
  eventName: string;
  system: number;
  occurredAt: number;
  receivedAt: number;
  sequence: number | null;
  nodeCount: number;
  propertiesJson: string;
}

export interface CustomEventListItem {
  eventId: string;
  visitId: string | null;
  eventName: string;
  system: boolean;
  occurredAt: number;
  receivedAt: number;
  sequence: number | null;
  nodeCount: number;
  valueCount: number;
}

export interface CustomEventDetail extends CustomEventListItem {
  siteId: string;
  eventData: unknown;
}

/** Scalar JSON node count; the legacy value_count meaning. */
export function countJsonScalars(value: unknown): number {
  if (Array.isArray(value)) {
    return value.reduce<number>(
      (total, item) => total + countJsonScalars(item),
      0,
    );
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).reduce<number>(
      (total, item) => total + countJsonScalars(item),
      0,
    );
  }
  return 1;
}

/** JSON.parse defines own data properties, so keys like "__proto__" stay data. */
function parseProperties(json: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function listItem(row: CustomEventRow, data: Record<string, unknown>) {
  return {
    eventId: String(row.eventId ?? ""),
    visitId: row.visitId ?? null,
    eventName: String(row.eventName ?? ""),
    system: Boolean(row.system),
    occurredAt: Number(row.occurredAt ?? 0),
    receivedAt: Number(row.receivedAt ?? 0),
    sequence: row.sequence === null ? null : Number(row.sequence),
    nodeCount: Number(row.nodeCount ?? 0),
    valueCount: countJsonScalars(data),
  };
}

const EVENT_ROW_COLUMNS = `
        ce.event_id AS eventId,
        si.site_id AS siteId,
        ce.visit_id AS visitId,
        cen.name AS eventName,
        (ce.event_name_id < 0) AS system,
        ce.occurred_at AS occurredAt,
        ce.received_at AS receivedAt,
        ce.sequence,
        ce.node_count AS nodeCount,
        ce.properties_json AS propertiesJson`;

export async function readCustomEventsForVisit(
  env: Env,
  siteId: string,
  visitId: string,
  limit = 100,
): Promise<CustomEventListItem[]> {
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 500);
  const rows = await createDatabaseRuntime(env.DB).all<CustomEventRow>({
    sql: `
      SELECT ${EVENT_ROW_COLUMNS}
      FROM events ce
      INNER JOIN event_names cen
        ON cen.id = ce.event_name_id
      INNER JOIN site_identities si
        ON si.site_pk = ce.site_pk
      WHERE ce.site_pk = ${SITE_PK_FROM_SITE_ID_SQL} AND ce.visit_id = ?
      ORDER BY ce.occurred_at ASC, ce.sequence ASC, ce.event_pk ASC
      LIMIT ?
    `,
    bindings: [siteId, visitId, safeLimit],
    tag: "analytics.events.all",
  });
  return rows.results.map((row) =>
    listItem(row, parseProperties(row.propertiesJson)),
  );
}

export async function readCustomEventVisitId(
  env: Env,
  siteId: string,
  eventId: string,
): Promise<string | null> {
  const row = await createDatabaseRuntime(env.DB).first<{
    visitId: string | null;
  }>({
    sql: `
      SELECT visit_id AS visitId
      FROM events
      WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL} AND event_id = ?
      LIMIT 1
    `,
    bindings: [siteId, eventId],
    tag: "analytics.events.first",
  });
  return row?.visitId ?? null;
}

export async function readCustomEventDetail(
  env: Env,
  siteId: string,
  eventId: string,
): Promise<CustomEventDetail | null> {
  const event = await createDatabaseRuntime(env.DB).first<CustomEventRow>({
    sql: `
      SELECT ${EVENT_ROW_COLUMNS}
      FROM events ce
      INNER JOIN event_names cen
        ON cen.id = ce.event_name_id
      INNER JOIN site_identities si
        ON si.site_pk = ce.site_pk
      WHERE ce.site_pk = ${SITE_PK_FROM_SITE_ID_SQL} AND ce.event_id = ?
      LIMIT 1
    `,
    bindings: [siteId, eventId],
    tag: "analytics.events.first",
  });
  if (!event) return null;
  const eventData = parseProperties(event.propertiesJson);
  return {
    ...listItem(event, eventData),
    siteId: event.siteId,
    eventData,
  };
}

import type { DatabaseStatement } from "@/lib/db";

import type { ExpandedCustomEventData } from "./custom-event-json";
import type { BufferedCustomEventRow, DictionaryKind } from "./types";

export type LegacyEventStatementRow = Pick<
  BufferedCustomEventRow,
  | "eventId"
  | "siteId"
  | "visitId"
  | "occurredAt"
  | "receivedAt"
  | "sequence"
  | "userId"
  | "createdAt"
>;

export function dictionarySql(kind: DictionaryKind): {
  table: string;
  column: string;
} {
  if (kind === "name") {
    return { table: "custom_event_names", column: "name" };
  }
  if (kind === "key") {
    return { table: "custom_event_json_keys", column: '"key"' };
  }
  return { table: "custom_event_json_paths", column: "path" };
}

export function prepareDictionaryUpsertStatement(
  kind: DictionaryKind,
  siteId: string,
  sitePk: number,
  value: string,
  seenAt: number,
): DatabaseStatement {
  const spec = dictionarySql(kind);
  return {
    sql: `
      INSERT INTO ${spec.table} (site_id, site_pk, ${spec.column}, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(site_pk, ${spec.column}) DO UPDATE SET
        last_seen_at = excluded.last_seen_at
    `,
    bindings: [siteId, sitePk, value, seenAt, seenAt],
    tag: `ingest.dictionary.${kind}.upsert`,
  };
}

export function prepareDictionaryLookupStatement(
  kind: DictionaryKind,
  sitePk: number,
  value: string,
): DatabaseStatement {
  const spec = dictionarySql(kind);
  return {
    sql: `
      SELECT id
      FROM ${spec.table}
      WHERE site_pk = ? AND ${spec.column} = ?
      LIMIT 1
    `,
    bindings: [sitePk, value],
    tag: `ingest.dictionary.${kind}.first`,
  };
}

export function prepareCustomEventStatements(
  row: LegacyEventStatementRow,
  expanded: ExpandedCustomEventData,
  ids: {
    eventNameId: number;
    keyIds: Map<string, number>;
    pathIds: Map<string, number>;
  },
  sitePk: number,
): DatabaseStatement[] {
  const eventStatement: DatabaseStatement = {
    sql: `
      INSERT OR IGNORE INTO custom_events (
        event_id, site_id, site_pk, visit_id, event_name_id, occurred_at, received_at,
        sequence, node_count, value_count, user_id, ae_synced_at, created_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?
      FROM visits
      WHERE site_pk = ? AND visit_id = ?
      LIMIT 1
    `,
    bindings: [
      row.eventId,
      row.siteId,
      sitePk,
      row.visitId,
      ids.eventNameId,
      row.occurredAt,
      row.receivedAt,
      row.sequence,
      expanded.nodes.length,
      expanded.values.length,
      row.userId || null,
      row.createdAt,
      sitePk,
      row.visitId,
    ],
    tag: "ingest.custom_events.insert",
  };

  const nodeStatements = expanded.nodes.map((node) => {
    const pathId = ids.pathIds.get(node.path);
    if (pathId === undefined) {
      throw new Error(`Missing custom event path id for ${node.path}`);
    }
    const keyId = node.key === null ? null : ids.keyIds.get(node.key);
    if (node.key !== null && keyId === undefined) {
      throw new Error(`Missing custom event key id for ${node.key}`);
    }
    return {
      sql: `
        INSERT OR IGNORE INTO custom_event_json_nodes (
          event_pk, node_id, parent_node_id, key_id, path_id, value_type,
          member_order, array_index, depth
        )
        SELECT event_pk, ?, ?, ?, ?, ?, ?, ?, ?
        FROM custom_events
        WHERE event_id = ?
      `,
      bindings: [
        node.nodeId,
        node.parentNodeId,
        keyId ?? null,
        pathId,
        node.valueType,
        node.memberOrder,
        node.arrayIndex,
        node.depth,
        row.eventId,
      ],
      tag: "ingest.custom_event_json_nodes.insert",
    };
  });

  const valueStatements = expanded.values.map((value) => {
    const pathId = ids.pathIds.get(value.path);
    if (pathId === undefined) {
      throw new Error(`Missing custom event value path id for ${value.path}`);
    }
    return {
      sql: `
        INSERT OR IGNORE INTO custom_event_json_values (
          event_pk, node_id, site_id, site_pk, event_name_id, path_id, occurred_at,
          scope_node_id, value_type, string_value, string_hash, number_value,
          boolean_value
        )
        SELECT event_pk, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        FROM custom_events
        WHERE event_id = ?
      `,
      bindings: [
        value.nodeId,
        row.siteId,
        sitePk,
        ids.eventNameId,
        pathId,
        row.occurredAt,
        value.scopeNodeId,
        value.valueType,
        value.stringValue,
        value.stringHash,
        value.numberValue,
        value.booleanValue,
        row.eventId,
      ],
      tag: "ingest.custom_event_json_values.insert",
    };
  });

  return [eventStatement, ...nodeStatements, ...valueStatements];
}

/** LogDO variant: dictionary creation and event writes share one fenced batch. */
export function prepareAtomicCustomEventStatements(
  row: LegacyEventStatementRow & { eventName: string },
  expanded: ExpandedCustomEventData,
  sitePk: number,
): DatabaseStatement[] {
  const seenAt = Math.max(0, Math.floor(row.receivedAt / 1000));
  const dictionaries = [
    prepareDictionaryUpsertStatement(
      "name",
      row.siteId,
      sitePk,
      row.eventName,
      seenAt,
    ),
    ...expanded.keys.map((key) =>
      prepareDictionaryUpsertStatement("key", row.siteId, sitePk, key, seenAt),
    ),
    ...expanded.paths.map((path) =>
      prepareDictionaryUpsertStatement(
        "path",
        row.siteId,
        sitePk,
        path,
        seenAt,
      ),
    ),
  ];
  const parentGuard: DatabaseStatement = {
    sql: `
      SELECT CASE WHEN EXISTS (
        SELECT 1 FROM visits WHERE site_pk = ? AND visit_id = ?
      ) THEN 1 ELSE json('parent_visit_missing') END
    `,
    bindings: [sitePk, row.visitId],
    tag: "ingest.custom_events.parent_guard",
  };
  const event: DatabaseStatement = {
    sql: `
      INSERT OR IGNORE INTO custom_events (
        event_id, site_id, site_pk, visit_id, event_name_id, occurred_at, received_at,
        sequence, node_count, value_count, user_id, ae_synced_at, created_at
      )
      SELECT ?, ?, ?, ?, (SELECT id FROM custom_event_names WHERE site_pk = ? AND name = ?),
        ?, ?, ?, ?, ?, ?, NULL, ?
      FROM visits
      WHERE site_pk = ? AND visit_id = ?
      LIMIT 1
    `,
    bindings: [
      row.eventId,
      row.siteId,
      sitePk,
      row.visitId,
      sitePk,
      row.eventName,
      row.occurredAt,
      row.receivedAt,
      row.sequence,
      expanded.nodes.length,
      expanded.values.length,
      row.userId || null,
      row.createdAt,
      sitePk,
      row.visitId,
    ],
    tag: "ingest.custom_events.insert",
  };
  const nodes: DatabaseStatement[] = expanded.nodes.map((node) => {
    const keyLookup =
      node.key === null
        ? "NULL"
        : '(SELECT id FROM custom_event_json_keys WHERE site_pk = ? AND "key" = ?)';
    return {
      sql: `
        INSERT OR IGNORE INTO custom_event_json_nodes (
          event_pk, node_id, parent_node_id, key_id, path_id, value_type,
          member_order, array_index, depth
        )
        SELECT event_pk, ?, ?, ${keyLookup},
          (SELECT id FROM custom_event_json_paths WHERE site_pk = ? AND path = ?),
          ?, ?, ?, ?
        FROM custom_events WHERE event_id = ?
      `,
      bindings: [
        node.nodeId,
        node.parentNodeId,
        ...(node.key === null ? [] : [sitePk, node.key]),
        sitePk,
        node.path,
        node.valueType,
        node.memberOrder,
        node.arrayIndex,
        node.depth,
        row.eventId,
      ],
      tag: "ingest.custom_event_json_nodes.insert",
    };
  });
  const values: DatabaseStatement[] = expanded.values.map((value) => ({
    sql: `
      INSERT OR IGNORE INTO custom_event_json_values (
        event_pk, node_id, site_id, site_pk, event_name_id, path_id, occurred_at,
        scope_node_id, value_type, string_value, string_hash, number_value,
        boolean_value
      )
      SELECT event_pk, ?, ?, ?,
        (SELECT id FROM custom_event_names WHERE site_pk = ? AND name = ?),
        (SELECT id FROM custom_event_json_paths WHERE site_pk = ? AND path = ?),
        ?, ?, ?, ?, ?, ?, ?
      FROM custom_events WHERE event_id = ?
    `,
    bindings: [
      value.nodeId,
      row.siteId,
      sitePk,
      sitePk,
      row.eventName,
      sitePk,
      value.path,
      row.occurredAt,
      value.scopeNodeId,
      value.valueType,
      value.stringValue,
      value.stringHash,
      value.numberValue,
      value.booleanValue,
      row.eventId,
    ],
    tag: "ingest.custom_event_json_values.insert",
  }));
  return [parentGuard, ...dictionaries, event, ...nodes, ...values];
}

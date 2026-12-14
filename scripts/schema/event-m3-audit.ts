/**
 * Read-only pre-upgrade audit of legacy custom events for the M3 migration
 * (0058). It never writes and can run against any pre-0058 database:
 *
 *   tsx scripts/db.ts --action audit:events --target cf
 *
 * Reported semantic changes of the standard migration:
 * - userSnapshotMismatches: legacy events whose event-time user_id snapshot
 *   differs from the linked Visit's current user_id. M3 linked events use the
 *   Visit's current identity, so these rows change attribution.
 * - userSnapshotOnly: subset where the Visit has no user at all; the user id
 *   is no longer attributable from the event.
 * - missingVisit: events whose Visit row is gone (FK cascades make this rare).
 * - reservedNameEvents / systemNameEvents: historical "@" names, which stay
 *   ordinary events (never trusted revenue).
 * - observationNameEvents / observationNames: historical "#" names; they stay
 *   ordinary events with positive ids and never become registered "#"
 *   observations. New ingestion rejects unregistered "#"/"@" names.
 * - outboundClickEvents: the SDK's ordinary "outbound_click" auto events; a
 *   future "#outbound_click" observation must not be merged with them.
 * - nonZeroSequence: events with a real sequence (0 maps to NULL).
 * - aeSynced: rows marked as delivered to Analytics Engine; the migration
 *   never re-sends them.
 * - invalidRows / invalidNames: rows the migration guards would reject.
 * - estimatedRowsRead: rough D1 read cost of the copy (local measurement:
 *   about 150 reads per ordinary event, 530 per complex nested event).
 */
export const EVENT_M3_AUDIT_SQL = `SELECT
  (SELECT count(*) FROM custom_events) AS events,
  (SELECT coalesce(sum(node_count), 0) FROM custom_events) AS nodes,
  (SELECT count(*) FROM custom_events ce JOIN visits v
     ON v.site_pk = ce.site_pk AND v.visit_id = ce.visit_id
   WHERE ce.user_id IS NOT NULL AND ce.user_id <> ''
     AND (v.user_id IS NULL OR v.user_id <> ce.user_id)) AS userSnapshotMismatches,
  (SELECT count(*) FROM custom_events ce JOIN visits v
     ON v.site_pk = ce.site_pk AND v.visit_id = ce.visit_id
   WHERE ce.user_id IS NOT NULL AND ce.user_id <> ''
     AND (v.user_id IS NULL OR v.user_id = '')) AS userSnapshotOnly,
  (SELECT count(*) FROM custom_events ce LEFT JOIN visits v
     ON v.site_pk = ce.site_pk AND v.visit_id = ce.visit_id
   WHERE v.visit_id IS NULL) AS missingVisit,
  (SELECT count(*) FROM custom_events ce JOIN custom_event_names n ON n.id = ce.event_name_id
   WHERE substr(n.name, 1, 1) = '@') AS reservedNameEvents,
  (SELECT count(*) FROM custom_events ce JOIN custom_event_names n ON n.id = ce.event_name_id
   WHERE n.name IN ('@purchase', '@refund')) AS systemNameEvents,
  (SELECT count(*) FROM custom_events ce JOIN custom_event_names n ON n.id = ce.event_name_id
   WHERE substr(n.name, 1, 1) = '#') AS observationNameEvents,
  (SELECT count(*) FROM custom_event_names WHERE substr(name, 1, 1) = '#') AS observationNames,
  (SELECT count(*) FROM custom_events ce JOIN custom_event_names n ON n.id = ce.event_name_id
   WHERE n.name = 'outbound_click') AS outboundClickEvents,
  (SELECT count(*) FROM custom_events WHERE sequence <> 0) AS nonZeroSequence,
  (SELECT count(*) FROM custom_events WHERE ae_synced_at IS NOT NULL) AS aeSynced,
  (SELECT count(*) FROM custom_event_names
   WHERE site_pk <= 0 OR length(name) NOT BETWEEN 1 AND 120) AS invalidNames,
  (SELECT count(*) FROM custom_events e
     LEFT JOIN custom_event_names n ON n.id = e.event_name_id AND n.site_pk = e.site_pk
   WHERE n.id IS NULL
     OR length(e.event_id) NOT BETWEEN 1 AND 128
     OR length(e.visit_id) NOT BETWEEN 1 AND 128
     OR typeof(e.occurred_at) <> 'integer' OR e.occurred_at <= 0
     OR typeof(e.received_at) <> 'integer' OR e.received_at <= 0
     OR typeof(e.sequence) <> 'integer'
     OR e.node_count NOT BETWEEN 1 AND 200) AS invalidRows,
  (SELECT count(*) FROM custom_events) > 200000 AS exceedsStandardMigration,
  (SELECT count(*) * 150 + coalesce(sum(node_count), 0) * 20 FROM custom_events) AS estimatedRowsRead`;

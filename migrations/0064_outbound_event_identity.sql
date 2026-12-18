-- insightflare: requires-quiescent-upgrade
-- P9 outbound identity. Keep legacy per-site dictionary rows as read-only
-- identity aliases; ingress normalizes the old wire name in the Registry.
-- Set-based updates preserve raw fact IDs and retained rollup JSON verbatim.
-- Ambiguous overlapping rollups cannot be added (distincts and coverage).
SELECT CASE WHEN EXISTS (
  SELECT 1 FROM event_hourly_rollups legacy
  JOIN event_names name ON name.id = legacy.event_name_id AND name.site_pk = legacy.site_pk
  JOIN event_hourly_rollups canonical
    ON canonical.site_pk = legacy.site_pk AND canonical.hour_bucket = legacy.hour_bucket
      AND canonical.event_name_id = -100
  WHERE name.name = 'outbound_click'
) THEN json('outbound_rollup_collision') ELSE 1 END;

-- A restart republishes the entire hour. Never let it erase a retained
-- rollup for a name whose raw facts have already expired.
SELECT CASE WHEN EXISTS (
  SELECT 1 FROM event_hourly_aggregation_state state
  JOIN event_hourly_rollups r ON r.site_pk = state.site_pk AND r.hour_bucket = state.claim_hour
  WHERE state.claim_token IS NOT NULL
    AND (
      SELECT count(*) FROM events e
      WHERE e.site_pk = r.site_pk
        AND e.event_name_id = r.event_name_id
        AND e.occurred_at >= state.claim_hour * 3600000
        AND e.occurred_at < (state.claim_hour + 1) * 3600000
        AND e.received_at <= r.input_cutoff_ms
    ) < r.event_count
    AND EXISTS (
      SELECT 1 FROM event_names old
      WHERE old.site_pk = state.site_pk AND old.name = 'outbound_click'
        AND (r.event_name_id = old.id OR EXISTS (
          SELECT 1 FROM events e
          WHERE e.site_pk = state.site_pk AND e.event_name_id = old.id
            AND e.occurred_at >= state.claim_hour * 3600000
            AND e.occurred_at < (state.claim_hour + 1) * 3600000
        ) OR EXISTS (
          SELECT 1 FROM json_each(state.checkpoint_json, '$.names') entry
          WHERE entry.key = CAST(old.id AS TEXT)
        ))
    )
) THEN json('outbound_checkpoint_retained_rollup') ELSE 1 END;

INSERT INTO event_property_definitions
  (site_pk, event_name_id, path_id, value_type, discovered_at, enum_state, numeric_rollup_from_hour)
SELECT d.site_pk, -100, d.path_id, d.value_type, d.discovered_at, d.enum_state, d.numeric_rollup_from_hour
FROM event_property_definitions d
JOIN event_names n ON n.id = d.event_name_id AND n.site_pk = d.site_pk
WHERE n.name = 'outbound_click';

UPDATE event_property_value_catalog AS c SET event_name_id = -100
WHERE (c.site_pk, c.event_name_id) IN (
  SELECT site_pk, id FROM event_names WHERE name = 'outbound_click' AND site_pk IS NOT NULL
);

DELETE FROM event_property_definitions AS d
WHERE (d.site_pk, d.event_name_id) IN (
  SELECT site_pk, id FROM event_names WHERE name = 'outbound_click' AND site_pk IS NOT NULL
);

UPDATE event_hourly_rollups AS r SET event_name_id = -100
WHERE (r.site_pk, r.event_name_id) IN (
  SELECT site_pk, id FROM event_names WHERE name = 'outbound_click' AND site_pk IS NOT NULL
);

-- Physical payload indexes may embed a literal old name ID. Refuse to
-- silently leave an enabled stale index; preflight must retire it first.
SELECT CASE WHEN EXISTS (
  SELECT 1 FROM event_payload_indexes i JOIN event_names n
    ON n.id = i.event_name_id AND n.site_pk = i.site_pk
  WHERE n.name = 'outbound_click' AND i.physical_status <> 'absent'
) THEN json('outbound_payload_index_requires_retirement') ELSE 1 END;

UPDATE event_payload_indexes AS i SET event_name_id = -100
WHERE (i.site_pk, i.event_name_id) IN (
  SELECT site_pk, id FROM event_names WHERE name = 'outbound_click' AND site_pk IS NOT NULL
);

-- Keep the hour/mode, watermark and any dirty marker. Invalidate stale
-- CAS and lease together so restart computes against the migrated facts.
UPDATE event_hourly_aggregation_state AS state
SET fact_revision = fact_revision + 1, step = 0, phase = 'compute',
    cursor_occurred_at = NULL, cursor_event_pk = NULL, checkpoint_json = '{}',
    lease_expires_at = 0, backoff_until = NULL
WHERE claim_token IS NOT NULL AND EXISTS (
  SELECT 1 FROM event_names old
  WHERE old.site_pk = state.site_pk AND old.name = 'outbound_click'
    AND (EXISTS (
      SELECT 1 FROM events e
      WHERE e.site_pk = state.site_pk AND e.event_name_id = old.id
        AND e.occurred_at >= state.claim_hour * 3600000
        AND e.occurred_at < (state.claim_hour + 1) * 3600000
    ) OR EXISTS (
      SELECT 1 FROM json_each(state.checkpoint_json, '$.names') entry
      WHERE entry.key = CAST(old.id AS TEXT)
    ))
);

UPDATE events AS e SET event_name_id = -100
WHERE (e.site_pk, e.event_name_id) IN (
  SELECT site_pk, id FROM event_names WHERE name = 'outbound_click' AND site_pk IS NOT NULL
);

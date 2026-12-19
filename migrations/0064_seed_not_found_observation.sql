-- Browser 404 observation; keep every existing event identity unchanged.
INSERT INTO event_names (id, site_pk, name, created_at)
VALUES (-102, NULL, '#404', 0);

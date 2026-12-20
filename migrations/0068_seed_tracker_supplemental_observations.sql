-- Add optional observations; no existing event names or facts are changed.
INSERT INTO event_names (id, site_pk, name, created_at)
VALUES
  (-128, NULL, '#anchor_navigation', 0),
  (-129, NULL, '#ui_interaction', 0),
  (-130, NULL, '#engagement', 0);

-- Add second-batch browser observations. Existing event names and facts are unchanged.
INSERT INTO event_names (id, site_pk, name, created_at)
VALUES
  (-110, NULL, '#media_start', 0),
  (-111, NULL, '#media_pause', 0),
  (-112, NULL, '#media_progress', 0),
  (-113, NULL, '#media_end', 0),
  (-114, NULL, '#media_error', 0),
  (-115, NULL, '#site_search', 0),
  (-121, NULL, '#internal_click', 0),
  (-122, NULL, '#contact_click', 0),
  (-123, NULL, '#share', 0),
  (-124, NULL, '#form_field', 0);

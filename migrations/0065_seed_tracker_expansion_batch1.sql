-- Add the first tracker expansion observations; existing facts and identities remain untouched.
INSERT INTO event_names (id, site_pk, name, created_at)
VALUES
  (-103, NULL, '#file_download', 0),
  (-104, NULL, '#element_click', 0),
  (-105, NULL, '#element_impression', 0),
  (-106, NULL, '#form_start', 0),
  (-107, NULL, '#form_submit', 0),
  (-108, NULL, '#copy', 0),
  (-109, NULL, '#webmcp_call', 0);

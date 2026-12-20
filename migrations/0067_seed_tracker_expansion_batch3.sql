-- Add third-batch browser observations. Existing event names and facts are unchanged.
INSERT INTO event_names (id, site_pk, name, created_at)
VALUES
  (-116, NULL, '#pwa_install_prompt', 0),
  (-117, NULL, '#pwa_install', 0),
  (-118, NULL, '#pwa_launch', 0),
  (-125, NULL, '#print', 0),
  (-126, NULL, '#network_change', 0),
  (-127, NULL, '#file_select', 0);

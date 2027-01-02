-- Authorization remains in ai_cf_hosts. Change points within a binding's
-- authorization interval select one source; no change point means server.
CREATE TABLE ai_cf_source_changes (
  host_id INTEGER NOT NULL REFERENCES ai_cf_hosts(id) ON DELETE CASCADE,
  from_hour INTEGER NOT NULL,
  is_primary INTEGER NOT NULL CHECK (is_primary IN (0,1)),
  PRIMARY KEY (host_id, from_hour)
);
INSERT INTO ai_cf_source_changes (host_id, from_hour, is_primary)
SELECT id, primary_from_hour, 1 FROM ai_cf_hosts
WHERE primary_from_hour IS NOT NULL AND (end_hour IS NULL OR primary_from_hour < end_hour);

-- A reservation changed by each settings writer (not by hourly workers).
ALTER TABLE ai_cf_sites ADD COLUMN settings_nonce TEXT NOT NULL DEFAULT '';

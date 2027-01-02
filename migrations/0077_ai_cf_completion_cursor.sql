-- Earliest post-attachment hour not yet settled. NULL initializes from the
-- original binding, NOT the current wall clock: old partial snapshots survive.
ALTER TABLE ai_cf_hosts ADD COLUMN next_complete_hour INTEGER;

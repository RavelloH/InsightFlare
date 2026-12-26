-- What the team decided about an insight. Nothing is stored for the rest.
ALTER TABLE site_insights ADD COLUMN handling TEXT
  CHECK (handling IN ('ignored', 'normal'));
ALTER TABLE site_insights ADD COLUMN handled_by_user_id TEXT
  REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE site_insights ADD COLUMN handled_at INTEGER;
-- How large the change was then, which is what the decision was about.
ALTER TABLE site_insights ADD COLUMN handled_peak REAL;

-- Counts the decisions, so that an analysis that has not seen the latest one
-- starts over instead of being stored.
ALTER TABLE site_insight_settings
  ADD COLUMN decisions INTEGER NOT NULL DEFAULT 0;

-- What the team decided about an insight. Nothing is stored for the rest.
ALTER TABLE site_insights ADD COLUMN handling TEXT
  CHECK (handling IN ('ignored', 'normal'));
ALTER TABLE site_insights ADD COLUMN handled_by_user_id TEXT
  REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE site_insights ADD COLUMN handled_at INTEGER;

-- Custom dashboards. Personal dashboards have team_id NULL and are always
-- private; team dashboards are private (owner only) or shared with the team.
-- Deletion is a hard delete. owner_user_id keeps ON DELETE RESTRICT so the
-- owned-resource lifecycle must clean up or transfer rows before an account
-- is deleted.
CREATE TABLE IF NOT EXISTS dashboards (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  team_id TEXT,

  visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private', 'team')),
  name TEXT NOT NULL
    CHECK (length(trim(name)) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT ''
    CHECK (length(description) <= 2000),
  icon TEXT NOT NULL DEFAULT ''
    CHECK (length(icon) <= 64),

  -- Cards with bindings plus defaults and layout. The application contract
  -- for config_version validates it.
  config_json TEXT NOT NULL
    CHECK (length(config_json) <= 262144),
  config_version INTEGER NOT NULL DEFAULT 1
    CHECK (config_version >= 1),
  -- Optimistic concurrency token incremented on every write.
  revision INTEGER NOT NULL DEFAULT 1
    CHECK (revision >= 1),

  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),

  CHECK (team_id IS NOT NULL OR visibility = 'private'),
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_dashboards_owner_team_updated
  ON dashboards(owner_user_id, team_id, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_dashboards_team_visibility_updated
  ON dashboards(team_id, visibility, updated_at DESC, id DESC);

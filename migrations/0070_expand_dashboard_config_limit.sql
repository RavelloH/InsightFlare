-- Rebuild the dashboards table within the standard migration transaction to
-- align config_json's CHECK limit with DASHBOARD_LIMITS.configBytes (1 MiB).
CREATE TABLE dashboard_config_limit_rebuild_guard (
  unsupported_schema_objects INTEGER NOT NULL CHECK (unsupported_schema_objects = 0)
);
INSERT INTO dashboard_config_limit_rebuild_guard
SELECT count(*) FROM sqlite_schema
-- DROP TABLE also drops table-owned triggers; never silently discard them.
WHERE tbl_name = 'dashboards' AND sql IS NOT NULL
  AND (type = 'trigger' OR (type = 'index' AND name NOT IN ('idx_dashboards_owner_team_updated', 'idx_dashboards_team_visibility_updated')));
-- Dropping a table can cascade deletes into child tables. Do not accept
-- any incoming foreign key unless this migration explicitly preserves it.
INSERT INTO dashboard_config_limit_rebuild_guard
SELECT count(*) FROM sqlite_schema AS t
JOIN pragma_foreign_key_list(t.name) AS fk
-- D1 denies reading its internal _cf_ tables, which would abort the migration.
WHERE t.type = 'table' AND substr(t.name, 1, 4) <> '_cf_'
  AND fk.[table] = 'dashboards' COLLATE NOCASE;
DROP TABLE dashboard_config_limit_rebuild_guard;

CREATE TABLE dashboards_next (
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
    CHECK (length(CAST(config_json AS BLOB)) <= 1048576),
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

INSERT INTO dashboards_next (
  id,
  owner_user_id,
  team_id,
  visibility,
  name,
  description,
  icon,
  config_json,
  config_version,
  revision,
  created_at,
  updated_at
)
SELECT
  id,
  owner_user_id,
  team_id,
  visibility,
  name,
  description,
  icon,
  config_json,
  config_version,
  revision,
  created_at,
  updated_at
FROM dashboards;

DROP TABLE dashboards;
ALTER TABLE dashboards_next RENAME TO dashboards;

CREATE INDEX idx_dashboards_owner_team_updated
  ON dashboards(owner_user_id, team_id, updated_at DESC, id DESC);

CREATE INDEX idx_dashboards_team_visibility_updated
  ON dashboards(team_id, visibility, updated_at DESC, id DESC);

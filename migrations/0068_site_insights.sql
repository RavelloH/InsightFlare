-- Automatic insights: who gets them and what was found. Sites without a row
-- get one with insights turned on as soon as they have data.
CREATE TABLE site_insight_settings (
  site_id TEXT PRIMARY KEY NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  time_zone TEXT NOT NULL,
  -- Half hours after midnight in the time zone at which the site is analyzed.
  run_slot INTEGER NOT NULL CHECK (run_slot BETWEEN 0 AND 47),
  -- Work asked for by a person that does not wait for the slot.
  pending TEXT CHECK (pending IN ('history', 'run')),
  -- First day with data. Days are counted like in site_insight_days.
  first_day INTEGER,
  -- Last day that was analyzed. No day is analyzed twice.
  last_day INTEGER,
  last_run_at INTEGER,
  -- Set while the last attempt has failed.
  failed_at INTEGER,
  -- Levels that became normal and scale the days before them.
  levels_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(levels_json)),
  updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE site_insights (
  id TEXT PRIMARY KEY NOT NULL,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  family TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('up', 'down')),
  status TEXT NOT NULL CHECK (status IN ('open', 'recovered', 'level', 'trend')),
  important INTEGER NOT NULL DEFAULT 0 CHECK (important IN (0, 1)),
  start_day INTEGER NOT NULL,
  -- Last day on which the change was seen.
  last_day INTEGER NOT NULL,
  time_zone TEXT NOT NULL,
  data_json TEXT NOT NULL CHECK (json_valid(data_json)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_site_insights_site_day
  ON site_insights(site_id, last_day DESC, id DESC);

-- What happened to an insight. Notification rules read on from the last
-- number they have seen so numbers must never be used again.
CREATE TABLE site_insight_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  insight_id TEXT NOT NULL REFERENCES site_insights(id) ON DELETE CASCADE,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  day INTEGER NOT NULL,
  -- 0 for days that were analyzed afterwards.
  notifiable INTEGER NOT NULL CHECK (notifiable IN (0, 1)),
  data_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data_json)),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_site_insight_changes_insight
  ON site_insight_changes(insight_id, id);
CREATE INDEX idx_site_insight_changes_site
  ON site_insight_changes(site_id, id);

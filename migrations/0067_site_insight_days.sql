-- What a site had on one calendar day of its own time zone, already counted.
-- Insights compare a day with the two months before it, and would otherwise
-- have to read all visits of that time again every day. The rows only repeat
-- visits and events and can be built again at any time.
CREATE TABLE site_insight_days (
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  -- Days since 1970-01-01 on the calendar of the time zone.
  day INTEGER NOT NULL CHECK (day >= 0),
  time_zone TEXT NOT NULL,
  data_json TEXT NOT NULL CHECK (json_valid(data_json)),
  -- By goal ID and with the fingerprint of the condition that was counted.
  goals_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(goals_json)),
  schema_version INTEGER NOT NULL,
  PRIMARY KEY (site_id, day)
);

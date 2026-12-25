-- Support hourly rollup active-visit checks (status IN ('open', 'hidden_pending'))
-- without scanning closed visits or dropping the legacy status = 'open' indexes
-- during rolling upgrades.
CREATE INDEX IF NOT EXISTS idx_visits_active_last_activity
  ON visits(last_activity_at)
  WHERE status IN ('open', 'hidden_pending');

CREATE INDEX IF NOT EXISTS idx_visits_active_site_pk_started_at
  ON visits(site_pk, started_at, status)
  WHERE status IN ('open', 'hidden_pending');

-- Automatic insights runs through the shared scheduled task lifecycle.
INSERT OR IGNORE INTO scheduled_task_schedule_state (task_key, enabled, next_run_at, schedule_anchor_at)
VALUES ('site_insights', 1, 0, unixepoch());

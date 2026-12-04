-- The reporting permission is an independent system config, not the task's enabled state.
INSERT INTO scheduled_task_schedule_state (task_key, enabled, next_run_at, schedule_anchor_at)
VALUES ('performance_report', 1, ((unixepoch() / 1800) + 1) * 1800, unixepoch());

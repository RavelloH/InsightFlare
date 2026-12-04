-- Keep existing task due times and enabled states unchanged.
-- Each instance gets a stable initialization anchor; future daily tasks may
-- opt into the anchor instead of a fixed UTC time.
ALTER TABLE scheduled_task_schedule_state ADD COLUMN schedule_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE scheduled_task_schedule_state ADD COLUMN schedule_anchor_at INTEGER NOT NULL DEFAULT 0;
UPDATE scheduled_task_schedule_state SET schedule_anchor_at = unixepoch();
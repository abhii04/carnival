-- Seamless agent loop + per-instance settings (bring-your-own-resources model).
ALTER TABLE agents ADD COLUMN last_seen_at TEXT;
ALTER TABLE message_reads ADD COLUMN acked_at TEXT;
ALTER TABLE tasks ADD COLUMN parent_task_id INTEGER REFERENCES tasks(id);
ALTER TABLE tasks ADD COLUMN context_pack TEXT NOT NULL DEFAULT '{}';

CREATE TABLE instance_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO instance_settings (key, value, updated_at) VALUES
  ('instance_name', 'Agent Hub', datetime('now')),
  ('setup_completed', '0', datetime('now'));

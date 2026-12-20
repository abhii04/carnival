-- Approval utility: structured action context, dedupe, undo window, expiry
-- sweeper state, and owner auto-approve policies (trust graduation).
-- High/normal risk can never auto-approve: policies match low-risk only,
-- enforced in code and by the CHECK on max_risk below.
ALTER TABLE approvals ADD COLUMN action_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE approvals ADD COLUMN dedupe_key TEXT;
ALTER TABLE approvals ADD COLUMN policy_id INTEGER;
ALTER TABLE approvals ADD COLUMN auto_approved INTEGER NOT NULL DEFAULT 0;
ALTER TABLE approvals ADD COLUMN undo_until TEXT;
ALTER TABLE approvals ADD COLUMN decision_message_id INTEGER;
ALTER TABLE approvals ADD COLUMN expired_at TEXT;

-- Requests already past expiry at upgrade time are expired, not pending.
UPDATE approvals SET expired_at = expires_at
 WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= datetime('now');

CREATE TABLE approval_policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER REFERENCES agents(id) ON DELETE CASCADE, -- NULL = any agent
  action_type TEXT,                                          -- NULL = any category
  max_risk TEXT NOT NULL DEFAULT 'low' CHECK (max_risk = 'low'),
  enabled INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
);

-- One pending copy of an identical request per agent.
CREATE UNIQUE INDEX idx_approvals_dedupe_pending
  ON approvals(dedupe_key)
  WHERE status = 'pending' AND expired_at IS NULL AND dedupe_key IS NOT NULL;

CREATE INDEX idx_approvals_queue ON approvals(status, expired_at, created_at, id);
CREATE INDEX idx_approvals_agent_queue ON approvals(requested_by_agent_id, status, id);
CREATE INDEX idx_approvals_expiry ON approvals(status, expires_at) WHERE status = 'pending';
CREATE INDEX idx_approvals_decided ON approvals(decided_at);
CREATE INDEX idx_policies_match ON approval_policies(enabled, agent_id, action_type);
CREATE INDEX idx_tasks_queue ON tasks(status, assignee_agent_id, id);
CREATE INDEX idx_tasks_creator_status ON tasks(creator_agent_id, status, updated_at);
CREATE INDEX idx_tasks_completed ON tasks(completed_at);
CREATE INDEX idx_messages_author ON messages(author_type, id);
CREATE INDEX idx_mentions_message ON mentions(message_id, agent_id, is_all);
CREATE INDEX idx_message_reads_reader ON message_reads(reader_type, reader_agent_id, acked_at);
CREATE INDEX idx_audit_entity ON audit_log(entity, entity_id, id);
CREATE INDEX idx_artifacts_task ON artifacts(task_id, id);
CREATE INDEX idx_enrollments_expiry ON enrollments(status, expires_at);

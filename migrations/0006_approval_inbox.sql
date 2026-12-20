-- Reposition: approval inbox. Approvals carry risk + expiry for fast owner
-- triage; tasks carry a structured completion report (an ack is not a
-- completion); audit rows record the permission/scope used and provenance.
ALTER TABLE approvals ADD COLUMN risk TEXT NOT NULL DEFAULT 'normal'
  CHECK (risk IN ('low','normal','high'));
ALTER TABLE approvals ADD COLUMN expires_at TEXT;
ALTER TABLE tasks ADD COLUMN completion_report TEXT NOT NULL DEFAULT '{}';
ALTER TABLE audit_log ADD COLUMN scope TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_log ADD COLUMN provenance TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_audit_actor ON audit_log(actor_type, actor_agent_id, created_at);
CREATE INDEX idx_audit_action ON audit_log(action, created_at);
CREATE INDEX idx_approvals_pending ON approvals(status, created_at);

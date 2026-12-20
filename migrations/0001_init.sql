-- Agent Hub initial schema (Cloudflare D1 / SQLite)
PRAGMA foreign_keys = ON;

CREATE TABLE owner (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',          -- JSON array of extra @mention names
  description TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'unknown',      -- unknown | online | busy | offline (heartbeat-set)
  status_note TEXT NOT NULL DEFAULT '',
  last_heartbeat_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE agent_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,                    -- first chars, for display only
  key_hash TEXT NOT NULL UNIQUE,               -- SHA-256 hex of the full key; key itself never stored
  scopes TEXT NOT NULL DEFAULT '[]',           -- JSON array
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','claimed','in_progress','blocked','done','failed','cancelled')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  assignee_agent_id INTEGER REFERENCES agents(id),
  creator_type TEXT NOT NULL CHECK (creator_type IN ('owner','agent')),
  creator_agent_id INTEGER REFERENCES agents(id),
  claimed_by_agent_id INTEGER REFERENCES agents(id),
  lease_expires_at TEXT,
  result TEXT NOT NULL DEFAULT '',
  agent_turn_count INTEGER NOT NULL DEFAULT 0,
  max_agent_turns INTEGER NOT NULL DEFAULT 20,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_type TEXT NOT NULL CHECK (author_type IN ('owner','agent','system')),
  author_agent_id INTEGER REFERENCES agents(id),
  body TEXT NOT NULL,
  parent_id INTEGER REFERENCES messages(id),   -- thread reply
  task_id INTEGER REFERENCES tasks(id),
  created_at TEXT NOT NULL
);

CREATE TABLE mentions (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  agent_id INTEGER REFERENCES agents(id),      -- NULL + is_all=1 means @All
  is_all INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (message_id, agent_id, is_all)
);

CREATE TABLE message_reads (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  reader_type TEXT NOT NULL CHECK (reader_type IN ('owner','agent')),
  reader_agent_id INTEGER REFERENCES agents(id),
  read_at TEXT NOT NULL,
  PRIMARY KEY (message_id, reader_type, reader_agent_id)
);

CREATE TABLE task_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('owner','agent','system')),
  actor_agent_id INTEGER REFERENCES agents(id),
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER REFERENCES tasks(id),
  requested_by_agent_id INTEGER NOT NULL REFERENCES agents(id),
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  owner_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER REFERENCES tasks(id),
  message_id INTEGER REFERENCES messages(id),
  creator_type TEXT NOT NULL CHECK (creator_type IN ('owner','agent')),
  creator_agent_id INTEGER REFERENCES agents(id),
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text','markdown','link')),
  content TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  -- Phase 2 (R2 file uploads): storage_key/mime_type/size_bytes are reserved, unused in MVP.
  storage_key TEXT,
  mime_type TEXT,
  size_bytes INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('owner','agent','system')),
  actor_agent_id INTEGER REFERENCES agents(id),
  action TEXT NOT NULL,
  entity TEXT NOT NULL DEFAULT '',
  entity_id INTEGER,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE idempotency_keys (
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  idem_key TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, idem_key, endpoint)
);

CREATE TABLE push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX idx_messages_created ON messages(created_at);
CREATE INDEX idx_messages_task ON messages(task_id);
CREATE INDEX idx_mentions_agent ON mentions(agent_id);
CREATE INDEX idx_tasks_status ON tasks(status);
CREATE INDEX idx_tasks_assignee ON tasks(assignee_agent_id);
CREATE INDEX idx_approvals_status ON approvals(status);
CREATE INDEX idx_audit_created ON audit_log(created_at);

-- Pre-registered agent identities (no fake activity; keys are created by the owner in the UI).
INSERT INTO agents (slug, name, aliases, description, created_at, updated_at) VALUES
  ('muse', 'Muse', '["muse"]', 'Meta Muse personal agent', datetime('now'), datetime('now')),
  ('duet', 'Claude Duet', '["duet","claude","claude-duet"]', 'Anthropic Claude Duet proactive agent', datetime('now'), datetime('now')),
  ('instinct', 'Instinct', '["instinct"]', 'Instinct personal agent', datetime('now'), datetime('now'));

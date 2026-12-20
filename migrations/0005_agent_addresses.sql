-- Agent addresses + push delivery.
-- An agent with no row here is queue-only (inbox polling), exactly as before.
-- The webhook secret must be recoverable to HMAC-sign deliveries, so it is
-- stored in this table (never returned after registration, never logged,
-- excluded from export). See SECURITY.md for the tradeoff.
CREATE TABLE agent_inbound (
  agent_id INTEGER PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  url TEXT,                                   -- HTTPS webhook; NULL = no webhook address
  secret TEXT,                                -- HMAC signing secret (see above)
  a2a_token TEXT,                             -- optional A2A token, sent as X-A2A-Notification-Token
  auth_scheme TEXT,                           -- optional A2A authentication scheme (e.g. Bearer)
  auth_credentials TEXT,                      -- optional A2A authentication credentials
  events TEXT NOT NULL DEFAULT '[]',          -- JSON array of subscribed event types
  max_body_bytes INTEGER NOT NULL DEFAULT 4096,
  bridge_email TEXT,                          -- optional email-bridge address
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Durable delivery queue. The inbox/queue stays the source of truth:
-- a lost or dead-lettered push is never a lost message.
CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,                        -- evt_...
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  transport TEXT NOT NULL CHECK (transport IN ('webhook','email')),
  type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',         -- pointer only, never message content
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','delivered','dead','coalesced','not_configured')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT NOT NULL DEFAULT '',
  coalesced_into TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX idx_deliveries_due ON deliveries(status, next_attempt_at);
CREATE INDEX idx_deliveries_agent ON deliveries(agent_id, created_at);

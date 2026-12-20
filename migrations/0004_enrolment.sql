-- Agent enrolment by pairing (device-code style) + API key expiry.
-- device_code is stored only as a SHA-256 hash; the issued API key is minted
-- at the single successful poll, so no plaintext key is ever stored.

ALTER TABLE agent_keys ADD COLUMN expires_at TEXT;
ALTER TABLE agent_keys ADD COLUMN rotated_from_id INTEGER REFERENCES agent_keys(id);

CREATE TABLE enrollments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  client_info TEXT NOT NULL DEFAULT '',
  requested_scopes TEXT NOT NULL DEFAULT '[]',
  ip TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','denied')),
  agent_id INTEGER REFERENCES agents(id),
  granted_scopes TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_poll_at TEXT,
  decided_at TEXT
);

CREATE INDEX idx_enrollments_status ON enrollments(status);

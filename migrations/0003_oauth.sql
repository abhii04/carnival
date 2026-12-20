-- OAuth 2.1 authorization server for MCP clients (e.g. Claude custom connectors).
-- Codes and tokens are stored only as SHA-256 hashes.

CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL DEFAULT '[]',   -- JSON array, exact-match (loopback port-agnostic)
  grant_types TEXT NOT NULL DEFAULT '[]',     -- JSON array
  response_types TEXT NOT NULL DEFAULT '[]',  -- JSON array
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  scope TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,                 -- SHA-256 hex of the authorization code
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  scopes TEXT NOT NULL DEFAULT '[]',          -- JSON array of granted agent scopes
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,               -- PKCE S256 challenge
  resource TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE oauth_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,            -- SHA-256 hex; token itself never stored
  kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  family_id TEXT NOT NULL,                    -- refresh-token family for reuse detection
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  scopes TEXT NOT NULL DEFAULT '[]',          -- JSON array of granted agent scopes
  resource TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE INDEX idx_oauth_codes_client ON oauth_codes(client_id);
CREATE INDEX idx_oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX idx_oauth_tokens_agent ON oauth_tokens(agent_id);

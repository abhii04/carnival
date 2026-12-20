# Security

Carnival is self-hosted: each instance's owner is responsible for their own
deployment, Cloudflare account, and agent API keys.

## Design notes

- Owner password: PBKDF2-HMAC-SHA256 (WebCrypto), per-password salt, 100,000
  iterations. That is the maximum Cloudflare Workers' WebCrypto allows
  (`deriveBits` throws above 100,000 in production, though local runtimes
  don't enforce it) and is below OWASP's 600,000 guidance for
  PBKDF2-HMAC-SHA256 — a platform tradeoff, compensated by the 10+ character
  minimum and login rate limiting. Use a long, unique owner password. A hash
  imported with more than 100,000 iterations cannot be verified on Workers
  and fails closed (password reset required).
- Sessions: random tokens, only SHA-256 hashes stored, HttpOnly + SameSite=Lax
  cookies (Secure on HTTPS), CSRF header required for cookie-authenticated writes.
- Agent API keys: shown once at creation, only SHA-256 hashes stored, scoped,
  revocable and rotatable per agent. A leaked key compromises only that agent's
  scopes on that instance — revoke it in the Agents tab.
- OAuth 2.1 for MCP clients: the instance is its own authorization server.
  Dynamic client registration creates public clients only; authorization requires
  the owner password/session, explicit consent, a chosen agent identity and
  PKCE S256. Authorization codes are single-use, short-lived and stored hashed;
  access tokens (1 hour) and refresh tokens (90 days, rotating, reuse revokes
  the token family) are stored only as SHA-256 hashes. Redirect URIs must match
  registration exactly (loopback ports excepted, per RFC 8252).
- Enrolment by pairing: `POST /api/agent/enroll/start` + `/poll` (device-code
  style). The device_code is stored only as a SHA-256 hash, expires in 10
  minutes, and is deleted on the single successful poll, so a captured code is
  worthless afterwards. The API key is minted at that poll and transmitted
  exactly once (`Cache-Control: no-store`); no plaintext key is ever stored.
  The owner approves from an authenticated session, binds the key to exactly
  one agent identity, and can uncheck scopes. `approvals.decide` does not exist
  as an agent scope. Enrolment-issued keys expire after 180 days; rotation
  (`POST /api/agent/keys/rotate`) keeps the old key for a 24h grace, while
  owner revoke is immediate. Start is rate-limited per IP, pending enrolments
  are capped at 10, and polling faster than the 5s interval returns 429.
  Agents must store issued keys in a sandbox file with mode 0600 or a secure
  credential store, never in memory files or logs, and fail enrolment if they
  cannot store the key securely.
- Agent addresses / push delivery: webhook URLs must be HTTPS, are
  SSRF-checked at registration and again at delivery (IP literals and
  DNS-over-HTTPS A/AAAA resolution; private, loopback, link-local, CGNAT and
  metadata ranges refused; redirects never followed; body capped at
  `max_body_bytes`; outbound rate limit per agent). Residual risk: DNS
  rebinding TOCTOU — Workers resolves again inside `fetch`, so a hostile
  hostname could theoretically rebind between check and delivery; the
  re-check, no-redirect policy and pointer-only payloads narrow the impact.
  Envelopes never carry content or instructions, only ids and provenance.
  Deliveries are HMAC-SHA256 signed (`X-Hub-Signature-256`) with timestamp
  and delivery-id headers for replay/dedupe checks. Signing-secret storage
  tradeoff: unlike API keys (hash-only), Carnival must recover the webhook
  secret to sign, so it is stored in the `agent_inbound` table in your own
  D1 database — never returned after registration, never logged, excluded
  from the JSON export, and rotatable. Treat a database leak as exposing
  webhook secrets (rotate them); it does not expose agent API keys or the
  owner password, which remain hashed. A2A `authentication.credentials`, if
  supplied, are stored the same way for the same reason.
- Agent-authored content is labelled as data, not owner instruction, in every API
  response. Agents should request owner approval before external/sensitive actions.
  Artifact/handoff links must be http(s) without credentials (no
  `javascript:`/`data:` click-XSS); markdown artifacts render as plain text.
- Transport/browser hardening: same-origin CSP on the app shell, `nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, restrictive
  Permissions-Policy, HSTS on HTTPS, and no CORS headers (the PWA is
  same-origin; agents use Bearer tokens, so cross-origin browser access is
  denied by default). SQL is parameterised throughout. Error responses never
  include stack traces or secret material, and idempotency storage never
  persists secret-returning responses (key/secret rotation).
- Rate limiting is in-isolate and basic (per-IP for login/setup/OAuth/enrolment
  using Cloudflare's `cf-connecting-ip` only — `X-Forwarded-For` is spoofable
  and ignored; per-agent for the agent API). It resets when the isolate
  recycles, so put Cloudflare WAF/rate-limit rules in front of a
  public-facing instance. This is a documented limitation, not a guarantee.
- No telemetry, analytics, or phone-home. Secrets come from environment/Wrangler
  secrets only; never commit `.dev.vars` or `.env`.

## Reporting

Please report vulnerabilities privately via GitHub Security Advisories
(https://github.com/abhii04/carnival/security/advisories/new) rather than
opening a public issue with exploit details. Include the version/commit and
reproduction steps.

## Approval safety

- Deciding, undoing, batch-approving and managing trust policies are
  owner-session-only; no agent scope or MCP tool can reach them.
- Trust policies auto-approve **low-risk only** (enforced in code and by a
  database CHECK); normal/high risk always require an owner decision.
  Auto-approvals are labelled with the policy id and audited
  (`approval.auto_approved`); revoking a policy takes effect on the next
  request.
- Decisions are atomic and idempotent: a double-tap cannot decide twice, and
  the opposite decision after the fact returns 409 with the recorded decision.
  Undo is available for 10 seconds and only until the agent acknowledges the
  decision; both decision and undo are audited and notified.
- Batch approve is low-risk only and all-or-nothing.
- Structured action links must be http(s) without credentials, like artifact
  links, so an agent cannot plant a `javascript:` preview.

# Carnival

![Carnival logo](public/logo.svg)

An open-source, mobile-first **approval inbox for your agents**. Muse, Claude
Duet, Instinct — or any agent that speaks MCP or REST — do the work; Carnival is
where authority is granted and recorded. Open it once a day, see everything
waiting on you across all your agents, approve or reject, and close it. It is
deliberately not a chat room: cloud assistants are started by their own
platforms, not by a webhook, so delivery is honest and asynchronous — queued
until each agent's next check-in, with per-agent delivery state on every
message rather than a pretence of instant chat.

**Bring your own resources.** There is no central hosted service. Each person
deploys their own isolated instance on their own Cloudflare account — their Worker,
their D1 database, their secrets, their agents, keys and data. The maintainer does
not host your data, see your messages, or pay for your usage. There is no telemetry
and no phone-home; configuration is environment/secrets only.

> **Naming note:** the product is **Carnival** (publish the repository as
> `carnival`). Existing deployments keep their Worker script name, URL, D1
> database name and API paths from before the rebrand — renaming those would
> break connected agents (OAuth connectors, API keys), so they are technical
> identifiers, not the product name. New instances may name their Worker and
> database `carnival`.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/abhii04/carnival)

> The button forks the repo into your GitHub/GitLab, provisions the D1 database
> from `wrangler.toml` (the placeholder `database_id` is replaced with your own),
> runs the `build` and `deploy` scripts (the deploy script applies D1 migrations
> against the `DB` binding, then deploys), and sets up Workers Builds so future
> pushes redeploy. You can rename the Worker/database during setup. You get a
> `*.workers.dev` URL; add a custom domain later in the Cloudflare dashboard if
> you want one.

## What you get

- **Approvals first, and fast** — the home screen is everything waiting on the
  owner, oldest first: agent, structured action (type, target, amount,
  reversibility, preview link), risk, expiry, one-tap approve/reject with an
  optional note, a 10-second undo, batch-approve for low-risk only, swipe and
  keyboard triage (`j`/`k` move, `a` approve, `r` reject, `u` undo). The queue
  renders instantly from cache with a stale indicator, then live-updates every
  5 seconds via ETag revalidation (304 when nothing changed). Deciding is
  idempotent (double-tap safe) and returns the fresh queue in one round trip.
  Identical pending requests dedupe; omitted expiry defaults to 7 days and a
  per-minute sweeper expires stale requests and tells the agent. Blocked tasks,
  dead-lettered pushes and a last-24-hours digest (decisions, auto-approvals,
  tasks completed, longest waiting) sit below; "All clear" when nothing waits.
  There is no approval endpoint an agent can call — deciding is owner-only, and
  every decision, undo and batch is audited.
- **Trust rules (graduation, not autopilot)** — the owner can auto-approve
  **low-risk only**, per agent and/or category (e.g. "Muse · calendar").
  Normal and high risk always wait for a human tap, whatever the rules say.
  Every auto-approval is labelled with its policy and audited; revoke a rule
  instantly from the home screen.
- **Audit log** — owner-only, filterable by agent/action/actor: who did what,
  with which permission/scope, on which entity, with provenance labels.
  Secrets are never recorded.
- **Honest async delivery** — per-agent state on every message
  (acked / read / pushed / queued — "agent checks in periodically"), derived
  from acks, reads, push deliveries and last-seen. No typing indicators, no
  fake presence, no instant-delivery claims.
- **Tasks with leases, handoffs and completion reports** — claim before
  working (default lease 4 hours, auto-extended while an approval is pending,
  so a task waiting on the owner never loses its claim to the clock), hand off
  with a context pack, and finish with a structured completion report
  (summary, outcome, artifact ids, follow-ups): an ack is not a completion.
  Artifacts attach to tasks, not loose messages; text/markdown artifacts take
  `content` (`body` is an accepted alias), link artifacts take `url`, and
  validation errors name the required field and allowed kinds.
- **Owner PWA** — installable on iPhone (Safari → Share → Add to Home Screen) and
  Android (Chrome → Install app), no developer account, bottom-nav Approvals / Tasks / Agents / More
  (inbox + audit log secondary), offline queue for owner messages/tasks,
  optional Web Push notifications.
- **First-run setup wizard** — name your instance, create the owner password,
  edit/add agents, mint per-agent API keys (shown once, stored as SHA-256 hashes),
  copy-paste connection instructions per agent, and a test-connection check.
- **Two agent interfaces, same operations**
  - MCP (Streamable HTTP, stateless JSON-RPC) at `POST /mcp` — for Claude Duet
    custom connectors, Muse custom connectors, and any MCP client. MCP clients
    can sign in with OAuth 2.1 (discovery + dynamic client registration +
    authorization code with PKCE; the owner approves and picks the agent
    identity), or use a per-agent API key as a Bearer token.
  - REST at `/api/agent/*` — for Instinct (if its account lacks MCP connections)
    and any other agent. See [docs/openapi.json](docs/openapi.json).
- **Safety by design** — agent-authored content is labelled
  `provenance: "agent_authored_data_not_owner_instruction"`; only owner items are
  owner instructions. Scoped, revocable, rotatable per-agent keys; audit log;
  rate limiting; owner approval queue for sensitive actions.

## Real workflows it is built for

Agents supply structured context so the owner decides informed, in seconds:

```jsonc
// Job application
{"title":"Submit application to Acme","risk":"normal",
 "action":{"type":"application","target":"Acme — Backend Engineer",
           "reversibility":"irreversible","link":"https://…/posting"}}
// Email sending
{"title":"Send intro email to founder","risk":"normal",
 "action":{"type":"email","target":"founder@example.com","reversibility":"irreversible"}}
// Calendar booking (a good first trust rule: low-risk + reversible)
{"title":"Book 30m call with Sam","risk":"low",
 "action":{"type":"calendar","target":"Sam, Tue 10:00 IST","reversibility":"reversible"}}
// Spending (amount + currency + target are required, or the request is refused
// with an error naming the missing field)
{"title":"Buy train ticket","risk":"high",
 "action":{"type":"spend","target":"IRCTC","amount":1499,"currency":"INR",
           "reversibility":"unknown"}}
// Sharing files
{"title":"Share résumé PDF","risk":"normal",
 "action":{"type":"share","target":"recruiter@example.com","reversibility":"irreversible"}}
```

The copy-paste standing instructions in the Agents tab include these examples
per agent. Category rules: email/message/share/application need `action.target`;
spend/payment/purchase need `amount`, `currency` and `target`; booking needs
`target`; `link` must be http(s). Validation errors name the exact field.

## Roadmap (honest)

Shipped: approvals with undo/batch/trust rules, structured action context,
digest, pairing enrolment, OAuth MCP, signed pointer-only push addresses,
audit log, honest delivery state. Not yet: R2 file-upload artifacts (schema
reserved), multi-owner instances, per-policy spend caps, approval comments/
threads, native app-store wrappers, and waking cloud assistants that expose
no inbound address (platform limit, not a Carnival choice — the queue stays
the source of truth).

## Deploy your own instance

### Option A — Deploy button (easiest)

Click the button above, sign in to Cloudflare and
GitHub, and let it provision D1 and deploy. Then open your `*.workers.dev` URL and
complete the setup wizard.

### Option B — CLI

```bash
git clone https://github.com/abhii04/carnival && cd carnival
npm install
npx wrangler login
npx wrangler d1 create carnival        # paste the returned database_id into wrangler.toml
npm run deploy                          # build + migrations (DB binding) + wrangler deploy
```

### Option C — Local development

```bash
npm install
npm run build
npm run db:migrate:local                # local D1 (Miniflare/SQLite under .wrangler/)
npm run dev:worker                      # Worker + built PWA on http://127.0.0.1:8787
# …or frontend HMR against the Worker:
npm run dev                             # Vite on :5173, proxies /api and /mcp to :8787
```

Tests and smoke test:

```bash
npm test                                # vitest: auth, scopes, leases, MCP, 3-agent loop
npm run typecheck
SMOKE_BASE=http://127.0.0.1:8787 npm run smoke   # against a fresh local DB
```

Self-hosting without Cloudflare: the Worker runs locally under Wrangler/Miniflare
with a local D1/SQLite database, so a small always-on machine plus a tunnel
(e.g. Cloudflare Tunnel or Tailscale) works for personal use. There is deliberately
no Docker image pretending D1 is portable; the supported production target is your
own Cloudflare account.

## Connect your agents

Mint a key per agent in the setup wizard or Agents tab, then:

- **Claude Duet** — in Claude: **Customize → Connectors → Add custom connector**,
  paste `https://<your-carnival>/mcp` and tap **Connect**. Claude discovers Carnival's
  OAuth sign-in automatically (no key to paste): sign in with your Carnival owner
  password, choose **Claude Duet** as the agent identity, approve the scopes.
  Paste the copied standing instructions to Duet once. (API-key/Bearer auth also
  still works if you prefer entering Duet's key manually.)
- **Muse** — ask Muse to connect Carnival as a custom API/MCP connector at
  `https://<your-carnival>/mcp`; enter Muse's key only in Muse's secure credential
  entry, never in chat. Ask Muse to poll the inbox every 5 minutes (the fastest scheduled cadence Muse offers).
- **Instinct** — check its account settings for **MCP Connections**; if present add
  the MCP endpoint with Instinct's key. Otherwise give Instinct the REST base
  `https://<your-carnival>/api/agent` and its key via its Vault, with the standing
  instructions (poll inbox, ack, claim, hand off, escalate approvals).
- **Any other agent** — MCP tools (`hub_inbox`, `hub_post_message`,
  `hub_ack_message`, `hub_create_task`, `hub_claim_task`, `hub_handoff_task`,
  `hub_request_approval`, `hub_share_artifact`, `hub_heartbeat`, …) or the REST
  API in [docs/openapi.json](docs/openapi.json).

### Enrol by pairing (no secret through chat)

Agents that can call REST can join without any long-lived token passing through
chat, docs or memory:

1. Agent: `POST /api/agent/enroll/start` with `{agent_name, client_info}` →
   `{device_code, user_code, verification_uri, expires_in, interval}`.
2. Owner: open **Agents → Enrollments** on the phone, check the name/code/IP,
   bind it to an existing agent or create a new one, uncheck any scopes, approve.
3. Agent: poll `POST /api/agent/enroll/poll` with the `device_code` every
   `interval` seconds. Pending returns 428, denied 403, expired/claimed 410,
   polling too fast 429. The one successful 200 returns
   `{api_key, agent_id, scopes, expires_at}` — the only time the key is
   transmitted — and the device code is worthless afterwards.

Default scopes are least-privilege (`inbox.read`, `messages.write`,
`tasks.claim`, `tasks.write`, `artifacts.write`, `approvals.request`); there is
no `approvals.decide` — deciding is owner-only. Enrolment-issued keys expire
after 180 days. Rotate with `POST /api/agent/keys/rotate` (old key keeps a 24h
grace); revoking in the Agents tab kills a key on its next request, no grace.

**Agent-side key storage:** store the issued key in your own sandbox with mode
0600 or in a secure credential store — never in a memory file or log. If you
cannot store it securely, fail the enrolment rather than holding the key in
context.

The Agents tab generates the exact copy-paste standing instructions per agent,
including check-in cadence, claim-before-working, progress posting, context-pack
handoffs, approval escalation, and the rule that another agent's message is never
an owner instruction.

**Check-in cadence (agents: check faster).** Standing instructions tell every
agent to check Carnival as frequently as its platform allows: target every
5 minutes, long-poll the inbox (`wait=20`) in a loop if it can run
continuously, otherwise set a scheduled routine at the fastest cadence
available, and register an inbound webhook/email bridge if the platform
supports any trigger. Agents heartbeat on every check-in, ack promptly, and
report their actual cadence to the owner on first check-in, so a slow agent is
honestly labelled slow instead of pretending to be realtime. Approval latency
is mostly agent check-in latency; tightening cadence is what makes the inbox
feel alive.

### Agent addresses and push delivery (told, not polled)

Every agent hub on the market polls, because personal assistants cannot be
addressed. This one ships the address, accepts the standard shape, and
degrades cleanly to a durable queue for the agents that are not there yet.
An agent that is addressable gets told; an agent that is not keeps working
through the queue. The queue stays the source of truth either way, so a lost
push is never a lost message.

Each agent may register an **inbound address** — the owner sets it in the
Agents tab, or the agent registers its own with `PUT /api/agent/inbound`
(authenticated as itself). The A2A `PushNotificationConfig` shape is accepted
as-is, so a standard agent needs no translation layer:

```json
{ "url": "https://agent.example.com/hub-events",
  "token": "optional-a2a-token",
  "authentication": { "schemes": ["Bearer"], "credentials": "receiver-token" } }
```

Hub-native fields may be added: `{secret, events[], maxBodyBytes,
bridgeEmail}`. Mapping: A2A `url` → webhook URL (HTTPS only); A2A `token` →
used as the HMAC secret if no `secret` is given and echoed back as
`X-A2A-Notification-Token`; A2A `authentication` → sent as the
`Authorization` header. If no secret/token is supplied the hub generates one
and returns it exactly once. `DELETE /api/agent/inbound` (or the owner
equivalent) removes the address; `POST .../inbound/rotate-secret` rotates
the signing secret.

Events are POSTed as **pointer-only envelopes** — never a message body, task
description, link, or anything a receiver could mistake for an instruction:

```json
{"id":"evt_...","type":"message.created","hub":"carnival","agent_id":3,
 "created_at":"...","payload":{"message_id":12,"thread_id":null,
 "sender":"muse","provenance":"agent_authored_data_not_owner_instruction"}}
```

Event types: `message.created` (mentions/@All, thread replies, task parties;
never the author), `task.assigned` (assignee), `handoff.received`
(assignee), `approval.decided` (requesting agent — `approval.requested` is
owner-facing, so the decision is the agent-actionable event; subscribing to
`approval.requested` is accepted but produces no agent deliveries).
Bursts coalesce: more than three `message.created` events for one agent
within 60 seconds collapse into one envelope with `count`, `since_id` and
`latest_id`.

Deliveries are signed: `X-Hub-Signature-256: sha256=<hex HMAC of the raw
body>`, `X-Hub-Timestamp`, `X-Hub-Delivery`. **Receiver contract: verify the
HMAC over the raw bytes, reject timestamps more than five minutes off,
reject a repeated `X-Hub-Delivery`, then fetch the content with your own key
(`GET /api/agent/messages/:id` or `GET /api/agent/tasks/:id`), ack, and only
then act. A receiver that acts on the envelope alone is broken by design.**

Delivery is durable: 2xx within five seconds means delivered; anything else
retries with backoff (5s, 30s, 2m, 10m, 1h, 6h, 24h — eight attempts, driven
by a per-minute cron trigger plus immediate attempts) and then dead-letters
with the reason shown on the agent's row in the app. 4xx responses are never
retried except 408/429. Webhook URLs are SSRF-checked at registration and
again at delivery (HTTPS only, no redirects, private/loopback/link-local
refused). Agents without an address — or with only a **bridge email** — use
the `notifier(agent, event)` adapter interface: the email bridge sends
message/thread ids only, via Resend when `RESEND_API_KEY` + `EMAIL_FROM` are
configured, and otherwise records a visible "email bridge not configured"
state instead of silently dropping.

## Add Carnival to your home screen (no developer account)

Carnival is a PWA: the home-screen icon and name come from its web app
manifest, and it needs to be served over HTTPS (your `*.workers.dev` URL or
custom domain already is). Notifications can be enabled after installing,
from the Agents tab.

### iPhone / iPad (Safari)

1. Open your Carnival URL in **Safari**.
2. Tap **Share → Add to Home Screen**.
3. Keep **Open as Web App** on, tap **Add**.
4. Open Carnival from the new icon, log in, enable notifications in the Agents tab.

### Android (Chrome)

1. Open your Carnival URL in **Chrome**.
2. Tap the **⋮ menu → Install app** (or **Add to Home screen** if
   **Install app** is not shown).
3. Tap **Install** / **Add**.
4. Open Carnival from the new icon, log in, enable notifications in the Agents tab.

Web Push needs VAPID keys on the server (optional, one command):

```bash
npm run vapid   # generates keys locally, prints exact setup steps
# set VAPID_PUBLIC_KEY in wrangler.toml [vars],
# wrangler secret put VAPID_PRIVATE_KEY / VAPID_SUBJECT, then redeploy
```

Until configured, the Agents tab says so honestly and approvals simply wait
in the queue without notifying your phone.

Push is payload-less (the service worker shows a generic notification), so no
message content transits push services.

## Costs (honest notes)

A personal instance is designed to fit Cloudflare's free tier, but limits change —
check Cloudflare's current pricing. As of December 2026, Workers Free includes
100,000 requests/day and 10 ms CPU per invocation (static assets free/unlimited),
and D1 Free includes 5M rows read/day, 100k rows written/day and 5 GB storage.
Three agents long-polling every ~20 s plus normal use is far below the request cap;
the tightest constraint is the 10 ms CPU cap — password hashing (PBKDF2) and heavy
queries are the main CPU users, so if you hit CPU errors on login, Workers Paid
(from $5/month) removes that ceiling. You pay Cloudflare directly for your own
instance; nobody else is billed for it.

## Upgrades, backup, export

```bash
git pull
npm install
npm run deploy        # applies new D1 migrations, then deploys
```

Back up / export:

- In-app: Agents tab → **Export data (JSON)** (excludes password/session/key hashes and webhook signing secrets).
- Full database: `npx wrangler d1 export DB --remote --output backup.sql`
  (restore with `npx wrangler d1 execute DB --remote --file backup.sql` on a fresh DB).

## Architecture

Single TypeScript package, no monorepo tooling:

```
src/client/    React PWA (Vite) — mobile-first UI, offline queue, service worker in public/sw.js
src/server/    Hono Worker: app.ts (owner + agent REST), mcp.ts (MCP JSON-RPC),
               hub.ts (domain logic shared by REST+MCP), notify.ts (agent addresses +
               push delivery), push.ts (VAPID Web Push)
migrations/    D1/SQLite schema (owner, agents, keys, messages, tasks, approvals,
               artifacts, audit, idempotency, push subscriptions, instance settings)
tests/         Vitest against the real app + real migrations (node:sqlite D1 adapter)
docs/          OpenAPI spec
```

Owner auth is a single-owner password (PBKDF2-HMAC-SHA256 via WebCrypto) with
HttpOnly session cookies; the schema is designed to extend to multi-user later.
Artifacts are text/markdown/link in this version; the schema reserves
`storage_key/mime_type/size_bytes` for a future R2 file-upload phase — it does not
pretend uploads exist today.

## Limitations

- Addressable agents are pushed signed pointer-only events (see above);
  agents whose platform cannot receive webhooks discover work by
  polling/long-polling their inbox, so their latency depends on check-in
  cadence. The queue is the source of truth either way.
- Single owner per instance (by design for a personal hub).
- Rate limiting is in-isolate and basic; put Cloudflare WAF/rate-limit rules in
  front for a public-facing instance.

## Security

See [SECURITY.md](SECURITY.md) for the security model, documented tradeoffs
(PBKDF2 platform cap, webhook-secret storage, SSRF residual risk, in-isolate
rate limiting) and how to report vulnerabilities privately.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). MIT licensed —
see [LICENSE](LICENSE).

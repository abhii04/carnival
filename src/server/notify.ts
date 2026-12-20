// Agent addresses + push delivery.
//
// An addressable agent gets told, not polled. An agent without an inbound
// address keeps working through the queue. The queue (inbox) stays the source
// of truth either way, so a lost push is never a lost message.
//
// Event envelopes are pointers and nothing more: they never carry a message
// body, a task description, a link, or anything a receiver could mistake for
// an instruction. Receivers verify, dedupe, then FETCH the real content with
// their own key and ack before acting.
//
// Transports sit behind a notifier adapter interface; the core does not know
// or care which transport an agent uses (webhook today, email bridge, and
// whatever becomes possible later).
import { audit, getSetting, HubError, type Env } from './hub';
import { nowIso, randomToken } from './util';

export const EVENT_TYPES = [
  'message.created',
  'task.assigned',
  'approval.requested',
  'approval.decided', // deviation from the original spec list, documented in README:
  // approval.requested is an owner-facing event; the requesting agent is told
  // about the decision, which is the event it can act on.
  'handoff.received',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Retry delays after attempts 1..7; the 8th failure dead-letters. */
export const BACKOFF_SEC = [5, 30, 120, 600, 3600, 21600, 86400];
export const MAX_ATTEMPTS = 8;
/** message.created deliveries wait this long so bursts can coalesce. */
export const COALESCE_WINDOW_MS = 5_000;
export const COALESCE_THRESHOLD = 3;
export const COALESCE_SPAN_MS = 60_000;
const DELIVERY_TIMEOUT_MS = 5_000;
const MAX_PUSHES_PER_AGENT_PER_HOUR = 120;

export interface InboundConfig {
  url: string | null;
  secret: string | null;
  a2aToken: string | null;
  authScheme: string | null;
  authCredentials: string | null;
  events: string[];
  maxBodyBytes: number;
  bridgeEmail: string | null;
}

export function inboundView(row: any | null) {
  if (!row) return null;
  return {
    url: row.url ?? null,
    events: JSON.parse(row.events || '[]'),
    maxBodyBytes: row.max_body_bytes,
    bridgeEmail: row.bridge_email ?? null,
    hasSecret: !!row.secret,
    a2a: row.url
      ? {
          url: row.url,
          ...(row.a2a_token ? { token: '(set)' } : {}),
          ...(row.auth_scheme
            ? { authentication: { schemes: [row.auth_scheme], credentials: row.auth_credentials ? '(set)' : undefined } }
            : {}),
        }
      : null,
    updatedAt: row.updated_at,
  };
}

export async function getInbound(db: D1Database, agentId: number): Promise<any | null> {
  return db.prepare('SELECT * FROM agent_inbound WHERE agent_id = ?').bind(agentId).first<any>()
    .catch(() => null);
}

// ---------- SSRF guard ----------

function isPrivateIpv4(ip: string): boolean | null {
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
  const [a, b] = parts.map(Number);
  const c = parts.map(Number)[2];
  return a === 0 || a === 10 || a === 127
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)          // link-local incl. cloud metadata 169.254.169.254
    || (a === 100 && b >= 64 && b <= 127) // CGNAT shared address space
    || (a === 192 && b === 0 && c === 2)  // TEST-NET-1 documentation
    || (a === 198 && b === 51 && c === 100) // TEST-NET-2
    || (a === 203 && b === 0 && c === 113)  // TEST-NET-3
    || (a === 198 && (b === 18 || b === 19)) // benchmarking
    || (a === 192 && b === 88 && c === 99)   // 6to4 relay anycast (deprecated)
    || a >= 224;                          // multicast / reserved
}

function isPrivateIpv6(ip: string): boolean | null {
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  if (lower === '::1' || lower === '::') return true;
  const first = lower.split(':')[0];
  const head = parseInt(first || '0', 16);
  if (Number.isNaN(head)) return null;
  if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((head & 0xff00) === 0xff00) return true; // multicast
  // IPv4-mapped ::ffff:a.b.c.d and hex form ::ffff:7f00:1 (URL parsers
  // normalise the dotted form to hex, so both must be checked).
  const mapped = lower.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIpv4(mapped[1]);
  const mappedHex = lower.match(/::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16); const lo = parseInt(mappedHex[2], 16);
    return isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (lower.startsWith('64:ff9b:')) return true; // NAT64 well-known prefix embeds IPv4
  if ((head & 0xfff0) === 0x2001 && lower.split(':')[1] === 'db8') return true; // documentation
  return false;
}

export function ipIsPrivate(ip: string): boolean {
  return isPrivateIpv4(ip) ?? isPrivateIpv6(ip) ?? true; // unparseable = refuse
}

export type HostResolver = (host: string) => Promise<string[]>;

/** DNS-over-HTTPS resolution (Workers has no dns module). */
export const dohResolver: HostResolver = async (host) => {
  const ips: string[] = [];
  for (const type of ['A', 'AAAA']) {
    const res = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`,
      { headers: { accept: 'application/dns-json' } },
    );
    if (!res.ok) throw new Error(`DNS lookup failed (${res.status})`);
    const data: any = await res.json();
    for (const answer of data.Answer ?? []) {
      if (answer.type === 1 || answer.type === 28) ips.push(String(answer.data));
    }
  }
  return ips;
};

/**
 * Validate an inbound webhook URL: HTTPS only, no credentials, host must
 * resolve exclusively to public addresses. Checked at registration AND again
 * at delivery time. Residual risk: DNS rebinding between check and fetch
 * (TOCTOU) cannot be fully closed on Workers, which resolves again inside
 * fetch; the re-check plus no-redirect policy narrows the window. See
 * SECURITY.md.
 */
export async function validateInboundUrl(
  rawUrl: string, resolve: HostResolver = dohResolver,
): Promise<URL> {
  let url: URL;
  try { url = new URL(rawUrl); } catch {
    throw new HubError(400, 'bad_inbound_url', 'Inbound URL must be a valid URL');
  }
  if (url.protocol !== 'https:') {
    throw new HubError(400, 'bad_inbound_url', 'Inbound URL must be HTTPS');
  }
  if (url.username || url.password) {
    throw new HubError(400, 'bad_inbound_url', 'Inbound URL must not contain credentials');
  }
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
    throw new HubError(400, 'bad_inbound_url', 'Inbound URL host is not a public address');
  }
  const literal = isPrivateIpv4(host) ?? isPrivateIpv6(host);
  if (literal !== null) {
    if (literal) throw new HubError(400, 'bad_inbound_url', 'Inbound URL points at a private/loopback/link-local address');
    return url;
  }
  let ips: string[];
  try { ips = await resolve(host); } catch {
    throw new HubError(400, 'bad_inbound_url', 'Inbound URL host could not be resolved');
  }
  if (!ips.length || ips.some((ip) => ipIsPrivate(ip))) {
    throw new HubError(400, 'bad_inbound_url', 'Inbound URL host resolves to a private/loopback/link-local address');
  }
  return url;
}

// ---------- signing / receiver verification ----------

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Receiver-side verification helper (also the documented contract):
 * recompute the HMAC over the raw bytes, reject a timestamp more than five
 * minutes off, and reject a repeated X-Hub-Delivery id (idempotency).
 * Returns { ok } or { ok: false, reason }.
 */
export async function verifyHubSignature(
  secret: string, rawBody: string,
  headers: { signature?: string | null; timestamp?: string | null; delivery?: string | null },
  opts: { nowSec?: number; seenDeliveries?: Set<string> } = {},
): Promise<{ ok: boolean; reason?: string }> {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const ts = Number(headers.timestamp);
  if (!headers.timestamp || !Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) {
    return { ok: false, reason: 'timestamp outside 5-minute window' };
  }
  if (!headers.delivery) return { ok: false, reason: 'missing delivery id' };
  if (opts.seenDeliveries?.has(headers.delivery)) {
    return { ok: false, reason: 'replayed delivery' };
  }
  const expected = `sha256=${await hmacHex(secret, rawBody)}`;
  if (!headers.signature || !timingSafeEqualStr(expected, headers.signature)) {
    return { ok: false, reason: 'signature mismatch' };
  }
  opts.seenDeliveries?.add(headers.delivery);
  return { ok: true };
}

// ---------- registration ----------

export interface InboundInput {
  url?: string | null;
  secret?: string | null;
  token?: string | null; // A2A PushNotificationConfig.token
  authentication?: { schemes?: string[]; scheme?: string; credentials?: string } | null;
  events?: string[];
  maxBodyBytes?: number;
  bridgeEmail?: string | null;
}

/**
 * Create/replace an agent's inbound address. Accepts the Carnival shape
 * {url, secret, events, maxBodyBytes, bridgeEmail} and the A2A
 * PushNotificationConfig shape {url, token, authentication:{schemes,
 * credentials}} without a translation layer. Returns the view plus the
 * Carnival-generated secret exactly once (null when the caller supplied one or
 * the existing secret was kept).
 */
export async function setInbound(
  env: Env, agentId: number, input: InboundInput,
  opts: { resolve?: HostResolver } = {},
): Promise<{ inbound: any; secret: string | null }> {
  const existing = await getInbound(env.DB, agentId);
  const url = input.url === undefined ? (existing?.url ?? null) : input.url;
  if (url) await validateInboundUrl(url, opts.resolve);
  const events = input.events ?? (existing ? JSON.parse(existing.events || '[]') : [...EVENT_TYPES]);
  const badEvent = events.find((e: string) => !(EVENT_TYPES as readonly string[]).includes(e));
  if (badEvent) throw new HubError(400, 'bad_event', `Unknown event type "${badEvent}"`);
  const maxBodyBytes = Math.min(Math.max(input.maxBodyBytes ?? existing?.max_body_bytes ?? 4096, 512), 65536);
  const bridgeEmail = input.bridgeEmail === undefined ? (existing?.bridge_email ?? null) : input.bridgeEmail;
  if (bridgeEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(bridgeEmail)) {
    throw new HubError(400, 'bad_bridge_email', 'Bridge email is not a valid address');
  }
  if (!url && !bridgeEmail) {
    throw new HubError(400, 'empty_inbound', 'Provide a webhook url and/or a bridge email, or DELETE the address');
  }
  // Secret precedence: explicit secret > A2A token > existing > Carnival-generated.
  let secret: string | null = input.secret ?? input.token ?? existing?.secret ?? null;
  let generated: string | null = null;
  if (url && !secret) {
    secret = `whsec_${randomToken(32)}`;
    generated = secret;
  }
  const scheme = input.authentication?.schemes?.[0] ?? input.authentication?.scheme
    ?? existing?.auth_scheme ?? null;
  const credentials = input.authentication?.credentials ?? existing?.auth_credentials ?? null;
  const ts = nowIso();
  await env.DB.prepare(
    `INSERT INTO agent_inbound (agent_id, url, secret, a2a_token, auth_scheme, auth_credentials,
       events, max_body_bytes, bridge_email, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(agent_id) DO UPDATE SET url = excluded.url, secret = excluded.secret,
       a2a_token = excluded.a2a_token, auth_scheme = excluded.auth_scheme,
       auth_credentials = excluded.auth_credentials, events = excluded.events,
       max_body_bytes = excluded.max_body_bytes, bridge_email = excluded.bridge_email,
       updated_at = excluded.updated_at`,
  ).bind(agentId, url, secret, input.token ?? existing?.a2a_token ?? null, scheme, credentials,
    JSON.stringify(events), maxBodyBytes, bridgeEmail, existing?.created_at ?? ts, ts).run();
  return { inbound: inboundView(await getInbound(env.DB, agentId)), secret: generated };
}

export async function removeInbound(env: Env, agentId: number) {
  await env.DB.prepare('DELETE FROM agent_inbound WHERE agent_id = ?').bind(agentId).run();
}

export async function rotateInboundSecret(env: Env, agentId: number): Promise<string> {
  const existing = await getInbound(env.DB, agentId);
  if (!existing?.url) throw new HubError(404, 'no_inbound', 'Agent has no webhook address');
  const secret = `whsec_${randomToken(32)}`;
  await env.DB.prepare('UPDATE agent_inbound SET secret = ?, updated_at = ? WHERE agent_id = ?')
    .bind(secret, nowIso(), agentId).run();
  return secret;
}

// ---------- event recording ----------

export interface HubEvent {
  type: EventType;
  recipientAgentIds: number[];
  payload: Record<string, unknown>;
}

/**
 * Record durable deliveries for addressable recipients. Queue-only agents get
 * no delivery row and lose nothing: the inbox remains the source of truth.
 * message.created deliveries become due after a short coalescing window;
 * other types are due immediately.
 */
export async function recordEvent(env: Env, event: HubEvent, now = Date.now()): Promise<string[]> {
  const ids: string[] = [];
  const recipients = [...new Set(event.recipientAgentIds)];
  for (const agentId of recipients) {
    const inbound = await getInbound(env.DB, agentId);
    if (!inbound) continue;
    const subscribed: string[] = JSON.parse(inbound.events || '[]');
    if (!subscribed.includes(event.type)) continue;
    const due = new Date(now + (event.type === 'message.created' ? COALESCE_WINDOW_MS : 0)).toISOString();
    const transports: Array<'webhook' | 'email'> = [];
    if (inbound.url) transports.push('webhook');
    if (inbound.bridge_email) transports.push('email');
    for (const transport of transports) {
      const id = `evt_${randomToken(18)}`;
      await env.DB.prepare(
        `INSERT INTO deliveries (id, agent_id, transport, type, payload, status, attempts,
           next_attempt_at, created_at) VALUES (?,?,?,?,?,'pending',0,?,?)`,
      ).bind(id, agentId, transport, event.type, JSON.stringify(event.payload), due,
        new Date(now).toISOString()).run();
      ids.push(id);
    }
  }
  return ids;
}

/** Recipients for a timeline message: mentions, @All, thread parent, task parties. */
export async function emitMessageCreated(env: Env, messageId: number): Promise<string[]> {
  const msg = await env.DB.prepare(
    `SELECT m.*, a.slug AS author_slug FROM messages m
     LEFT JOIN agents a ON a.id = m.author_agent_id WHERE m.id = ?`,
  ).bind(messageId).first<any>();
  if (!msg) return [];
  const recipients = new Set<number>();
  const { results: mentionRows } = await env.DB.prepare(
    'SELECT agent_id, is_all FROM mentions WHERE message_id = ?',
  ).bind(messageId).all<any>();
  for (const row of mentionRows) {
    if (row.is_all) {
      const { results } = await env.DB.prepare('SELECT id FROM agents WHERE enabled = 1').all<any>();
      for (const a of results) recipients.add(a.id);
    } else if (row.agent_id) recipients.add(row.agent_id);
  }
  if (msg.parent_id) {
    const parent = await env.DB.prepare('SELECT author_agent_id FROM messages WHERE id = ?')
      .bind(msg.parent_id).first<any>();
    if (parent?.author_agent_id) recipients.add(parent.author_agent_id);
  }
  if (msg.task_id) {
    const task = await env.DB.prepare(
      'SELECT assignee_agent_id, claimed_by_agent_id FROM tasks WHERE id = ?',
    ).bind(msg.task_id).first<any>();
    if (task?.assignee_agent_id) recipients.add(task.assignee_agent_id);
    if (task?.claimed_by_agent_id) recipients.add(task.claimed_by_agent_id);
  }
  if (msg.author_agent_id) recipients.delete(msg.author_agent_id); // never notify the author
  return recordEvent(env, {
    type: 'message.created',
    recipientAgentIds: [...recipients],
    payload: {
      message_id: msg.id,
      thread_id: msg.parent_id ?? null,
      task_id: msg.task_id ?? null,
      sender: msg.author_type === 'agent' ? msg.author_slug : msg.author_type,
      provenance: msg.author_type === 'owner'
        ? 'owner_instruction' : 'agent_authored_data_not_owner_instruction',
    },
  });
}

export async function emitTaskAssigned(
  env: Env, taskId: number, assigneeAgentId: number | null, sender: string,
  provenance: string, type: EventType = 'task.assigned',
): Promise<string[]> {
  if (!assigneeAgentId) return [];
  return recordEvent(env, {
    type,
    recipientAgentIds: [assigneeAgentId],
    payload: { task_id: taskId, sender, provenance },
  });
}

export async function emitApprovalDecided(
  env: Env, approval: { id: number; requestedByAgentId: number; taskId: number | null; status: string },
): Promise<string[]> {
  return recordEvent(env, {
    type: 'approval.decided',
    recipientAgentIds: [approval.requestedByAgentId],
    payload: {
      approval_id: approval.id, task_id: approval.taskId,
      decision: approval.status, sender: 'owner', provenance: 'owner_instruction',
    },
  });
}

/** Notify a task creator about the latest system message on their task. */
export async function emitLatestSystemMessage(env: Env, taskId: number): Promise<string[]> {
  const row = await env.DB.prepare(
    `SELECT id FROM messages WHERE task_id = ? AND author_type = 'system' ORDER BY id DESC LIMIT 1`,
  ).bind(taskId).first<any>();
  return row ? emitMessageCreated(env, row.id) : [];
}

// ---------- delivery ----------

interface DeliveryContext {
  env: Env;
  now: number;
  fetchFn: typeof fetch;
  resolve: HostResolver;
}

interface Notifier {
  transport: 'webhook' | 'email';
  /** Returns an HTTP-like status; throws on transport failure. */
  send(ctx: DeliveryContext, delivery: any, inbound: any, envelope: any): Promise<{ status: number; note?: string }>;
}

const webhookNotifier: Notifier = {
  transport: 'webhook',
  async send(ctx, delivery, inbound, envelope) {
    if (!inbound.url) return { status: 410, note: 'inbound address removed' };
    // Re-check SSRF policy at delivery time, not just registration.
    await validateInboundUrl(inbound.url, ctx.resolve);
    const body = JSON.stringify(envelope);
    if (new TextEncoder().encode(body).length > inbound.max_body_bytes) {
      return { status: 413, note: 'envelope exceeds max_body_bytes' };
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-hub-signature-256': `sha256=${await hmacHex(inbound.secret ?? '', body)}`,
      'x-hub-timestamp': String(Math.floor(ctx.now / 1000)),
      'x-hub-delivery': delivery.id,
      'user-agent': 'AgentHub-Push/1.0',
    };
    if (inbound.a2a_token) headers['x-a2a-notification-token'] = inbound.a2a_token;
    if (inbound.auth_scheme && inbound.auth_credentials) {
      headers.authorization = `${inbound.auth_scheme} ${inbound.auth_credentials}`;
    }
    const res = await ctx.fetchFn(inbound.url, {
      method: 'POST', headers, body, redirect: 'manual',
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    return { status: res.status };
  },
};

const emailNotifier: Notifier = {
  transport: 'email',
  async send(ctx, delivery, inbound, envelope) {
    const apiKey = (ctx.env as any).RESEND_API_KEY as string | undefined;
    const from = (ctx.env as any).EMAIL_FROM as string | undefined;
    if (!apiKey || !from) {
      // Visible state, never a silent drop. Configuring the provider and
      // re-registering (or the next event) resumes delivery.
      return { status: 0, note: 'email bridge not configured' };
    }
    const p = envelope.payload ?? {};
    // Pointer only: message id and thread id, nothing else.
    const text = [
      `message_id: ${p.message_id ?? ''}`,
      `thread_id: ${p.thread_id ?? ''}`,
      `task_id: ${p.task_id ?? ''}`,
      `event: ${envelope.type}`,
      `delivery: ${delivery.id}`,
    ].join('\n');
    const res = await ctx.fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from, to: [inbound.bridge_email],
        subject: `[carnival] ${envelope.type}`, text,
      }),
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    return { status: res.status };
  },
};

const NOTIFIERS: Record<string, Notifier> = {
  webhook: webhookNotifier,
  email: emailNotifier,
};

async function buildEnvelope(env: Env, delivery: any, extra: Record<string, unknown> = {}) {
  return {
    id: delivery.id,
    type: delivery.type,
    hub: await getSetting(env.DB, 'instance_name', 'Carnival'),
    agent_id: delivery.agent_id,
    created_at: delivery.created_at,
    payload: { ...JSON.parse(delivery.payload || '{}'), ...extra },
  };
}

async function attemptDelivery(ctx: DeliveryContext, delivery: any, extra: Record<string, unknown> = {}) {
  const inbound = await getInbound(ctx.env.DB, delivery.agent_id);
  const attempts = delivery.attempts + 1;
  let status = 0;
  let note = '';
  if (!inbound) {
    status = 410; note = 'inbound address removed';
  } else {
    try {
      const envelope = await buildEnvelope(ctx.env, delivery, extra);
      const result = await NOTIFIERS[delivery.transport].send(ctx, delivery, inbound, envelope);
      status = result.status; note = result.note ?? '';
    } catch (err) {
      note = err instanceof Error ? err.message.slice(0, 300) : 'delivery failed';
      if (err instanceof HubError) status = 400; // SSRF re-check refusal: do not retry
    }
  }
  const ts = new Date(ctx.now).toISOString();
  if (status >= 200 && status < 300) {
    await ctx.env.DB.prepare(
      "UPDATE deliveries SET status = 'delivered', attempts = ?, delivered_at = ?, last_error = '' WHERE id = ?",
    ).bind(attempts, ts, delivery.id).run();
    return 'delivered';
  }
  if (delivery.transport === 'email' && note === 'email bridge not configured') {
    await ctx.env.DB.prepare(
      "UPDATE deliveries SET status = 'not_configured', attempts = ?, last_error = ? WHERE id = ?",
    ).bind(attempts, note, delivery.id).run();
    return 'not_configured';
  }
  const retryable = status === 0 || status === 408 || status === 429 || status >= 500;
  const reason = note || `HTTP ${status}`;
  if (!retryable || attempts >= MAX_ATTEMPTS) {
    await ctx.env.DB.prepare(
      "UPDATE deliveries SET status = 'dead', attempts = ?, last_error = ? WHERE id = ?",
    ).bind(attempts, reason, delivery.id).run();
    await audit(ctx.env.DB, { type: 'system' }, 'push.dead_letter', 'agent', delivery.agent_id,
      `${delivery.type} via ${delivery.transport}: ${reason}`);
    return 'dead';
  }
  const delaySec = BACKOFF_SEC[Math.min(attempts - 1, BACKOFF_SEC.length - 1)];
  await ctx.env.DB.prepare(
    'UPDATE deliveries SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?',
  ).bind(attempts, new Date(ctx.now + delaySec * 1000).toISOString(), reason, delivery.id).run();
  return 'retry';
}

/**
 * Process due deliveries: coalesce message.created bursts (>3 pending for one
 * agent within 60s collapse into one envelope with count/since_id/latest_id),
 * enforce the per-agent outbound rate limit, then attempt delivery.
 * Called from the cron handler, opportunistically on requests, and via
 * waitUntil right after an event is recorded.
 */
export async function processDueDeliveries(
  env: Env,
  opts: { now?: number; fetchFn?: typeof fetch; resolve?: HostResolver; limit?: number } = {},
): Promise<{ delivered: number; retried: number; dead: number; coalesced: number; notConfigured: number }> {
  const ctx: DeliveryContext = {
    env,
    now: opts.now ?? Date.now(),
    fetchFn: opts.fetchFn ?? fetch,
    resolve: opts.resolve ?? dohResolver,
  };
  const summary = { delivered: 0, retried: 0, dead: 0, coalesced: 0, notConfigured: 0 };
  const { results: due } = await env.DB.prepare(
    `SELECT * FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ?
     ORDER BY created_at ASC LIMIT ?`,
  ).bind(new Date(ctx.now).toISOString(), opts.limit ?? 100).all<any>().catch(() => ({ results: [] }));
  if (!due.length) return summary;

  // Group fresh message.created deliveries per agent+transport for coalescing.
  const groups = new Map<string, any[]>();
  const singles: any[] = [];
  for (const d of due) {
    const fresh = ctx.now - new Date(d.created_at).getTime() <= COALESCE_SPAN_MS;
    if (d.type === 'message.created' && d.attempts === 0 && fresh) {
      const key = `${d.agent_id}:${d.transport}`;
      groups.set(key, [...(groups.get(key) ?? []), d]);
    } else singles.push(d);
  }

  const runOne = async (delivery: any, extra: Record<string, unknown> = {}) => {
    // Per-agent outbound rate limit (attempts in the last hour).
    const hourAgo = new Date(ctx.now - 3600_000).toISOString();
    const recent = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM deliveries WHERE agent_id = ? AND attempts > 0
         AND created_at > ? AND id != ?`,
    ).bind(delivery.agent_id, hourAgo, delivery.id).first<any>();
    if (recent && recent.n >= MAX_PUSHES_PER_AGENT_PER_HOUR) {
      await env.DB.prepare('UPDATE deliveries SET next_attempt_at = ? WHERE id = ?')
        .bind(new Date(ctx.now + 60_000).toISOString(), delivery.id).run();
      summary.retried += 1;
      return;
    }
    const outcome = await attemptDelivery(ctx, delivery, extra);
    if (outcome === 'delivered') summary.delivered += 1;
    else if (outcome === 'dead') summary.dead += 1;
    else if (outcome === 'not_configured') summary.notConfigured += 1;
    else summary.retried += 1;
  };

  for (const group of groups.values()) {
    if (group.length > COALESCE_THRESHOLD) {
      const [first, ...rest] = group;
      const messageIds = group
        .map((d) => JSON.parse(d.payload || '{}').message_id)
        .filter((n) => typeof n === 'number');
      await runOne(first, {
        count: group.length,
        since_id: messageIds.length ? Math.min(...messageIds) : null,
        latest_id: messageIds.length ? Math.max(...messageIds) : null,
      });
      for (const d of rest) {
        await env.DB.prepare(
          "UPDATE deliveries SET status = 'coalesced', coalesced_into = ? WHERE id = ?",
        ).bind(first.id, d.id).run();
        summary.coalesced += 1;
      }
    } else {
      for (const d of group) await runOne(d);
    }
  }
  for (const d of singles) await runOne(d);
  return summary;
}

/** Fire-and-forget immediate processing (after the coalescing window). */
export function scheduleDelivery(env: Env, ctx?: { waitUntil: (p: Promise<any>) => void }) {
  const run = (async () => {
    await new Promise((r) => setTimeout(r, COALESCE_WINDOW_MS + 250));
    await processDueDeliveries(env).catch(() => undefined);
  })();
  if (ctx?.waitUntil) ctx.waitUntil(run);
  return run;
}

export async function deliverySummary(db: D1Database, agentId: number) {
  const { results } = await db.prepare(
    'SELECT * FROM deliveries WHERE agent_id = ? ORDER BY created_at DESC LIMIT 20',
  ).bind(agentId).all<any>().catch(() => ({ results: [] }));
  const dead = results.filter((d) => d.status === 'dead');
  return {
    deliveries: results.map((d) => ({
      id: d.id, transport: d.transport, type: d.type, status: d.status,
      attempts: d.attempts, lastError: d.last_error, createdAt: d.created_at,
      deliveredAt: d.delivered_at, nextAttemptAt: d.next_attempt_at,
    })),
    deadLetters: dead.map((d) => ({
      id: d.id, transport: d.transport, type: d.type, attempts: d.attempts,
      reason: d.last_error, createdAt: d.created_at,
    })),
  };
}

// HTTP API: owner session routes (/api/*), agent Bearer routes (/api/agent/*), MCP (/mcp).
import { Hono, type Context, type Next } from 'hono';
import { z } from 'zod';
import {
  ackMessage, agentInbox, agentView, approvalView, audit, batchApproveLowRisk, claimTask,
  createApprovalPolicy, createMessage, createTask, decideApproval, expireApprovals, getAgent,
  handoffTask, heartbeat, HubError, instanceInfo, listAgents, listApprovalPolicies,
  listApprovals, listMessages, listTasks, onboardingTemplate, requestApproval,
  revokeApprovalPolicy, setSetting, shareArtifact, taskDetail, undoApprovalDecision,
  updateTask, type Env,
} from './hub';
import { handleMcp, type AgentIdentity } from './mcp';
import {
  deliverySummary, emitApprovalDecided, emitLatestSystemMessage, emitMessageCreated,
  emitTaskAssigned, EVENT_TYPES, getInbound, inboundView, processDueDeliveries,
  removeInbound, rotateInboundSecret, scheduleDelivery, setInbound,
} from './notify';
import { sendOwnerPush } from './push';
import {
  AGENT_SCOPES, hashPassword, nowIso, randomToken, rateLimit, sha256Hex, verifyPassword,
} from './util';

type Vars = { agent: AgentIdentity };
type Ctx = Context<{ Bindings: Env; Variables: Vars }>;
const app = new Hono<{ Bindings: Env; Variables: Vars }>();

// Security headers on every API/OAuth/MCP response. No CORS headers are sent:
// the PWA is same-origin and agents authenticate with Bearer tokens, so
// cross-origin browser access is denied by default.
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Frame-Options', 'DENY');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  c.header('Cross-Origin-Resource-Policy', 'same-origin');
  if (new URL(c.req.url).protocol === 'https:') {
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
});

const SESSION_COOKIE = 'ah_session';
const SESSION_DAYS = 30;
/** Default lifetime for enrolment-issued and rotated API keys. */
const KEY_LIFETIME_DAYS = 180;

function fail(c: Ctx, err: unknown) {
  if (err instanceof HubError) return c.json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } }, err.status as any);
  if (err instanceof z.ZodError) {
    return c.json({ error: { code: 'validation', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') } }, 400);
  }
  console.error('unhandled error', err instanceof Error ? err.message : 'unknown');
  return c.json({ error: { code: 'internal', message: 'Internal error' } }, 500);
}

async function bodyJson(c: Ctx): Promise<any> {
  try { return await c.req.json(); } catch { throw new HubError(400, 'bad_json', 'Request body must be JSON'); }
}

function cookieValue(c: Ctx, name: string): string | null {
  const header = c.req.header('cookie') ?? '';
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

async function createSession(c: Ctx): Promise<string> {
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString();
  await c.env.DB.prepare('INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?,?,?)')
    .bind(await sha256Hex(token), nowIso(), expires).run();
  const secure = new URL(c.req.url).protocol === 'https:' ? '; Secure' : '';
  c.header('Set-Cookie', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`);
  return token;
}

async function ownerAuthenticated(c: Ctx): Promise<boolean> {
  const token = cookieValue(c, SESSION_COOKIE);
  if (!token) return false;
  const row = await c.env.DB.prepare('SELECT id, expires_at FROM sessions WHERE token_hash = ?')
    .bind(await sha256Hex(token)).first<any>();
  return !!row && new Date(row.expires_at).getTime() > Date.now();
}

async function requireOwner(c: Ctx, next: Next) {
  if (!(await ownerAuthenticated(c))) {
    return c.json({ error: { code: 'unauthenticated', message: 'Owner login required' } }, 401);
  }
  // CSRF guard for cookie-authenticated mutations (SameSite=Lax is the first line).
  if (c.req.method !== 'GET' && c.req.header('x-requested-with') !== 'agent-hub') {
    return c.json({ error: { code: 'csrf', message: 'Missing x-requested-with header' } }, 403);
  }
  await next();
}

async function authenticateAgent(c: Ctx): Promise<AgentIdentity | null> {
  const auth = c.req.header('authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return null;
  const key = auth.slice(7).trim();
  if (!key) return null;
  const row = await c.env.DB.prepare(
    `SELECT k.id AS key_id, k.scopes, k.expires_at, a.id, a.slug, a.name, a.enabled
       FROM agent_keys k JOIN agents a ON a.id = k.agent_id
      WHERE k.key_hash = ? AND k.revoked_at IS NULL`,
  ).bind(await sha256Hex(key)).first<any>();
  if (row && row.enabled && (!row.expires_at || new Date(row.expires_at).getTime() > Date.now())) {
    await c.env.DB.prepare('UPDATE agent_keys SET last_used_at = ? WHERE id = ?').bind(nowIso(), row.key_id).run();
    await c.env.DB.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?').bind(nowIso(), row.id).run();
    return { id: row.id, slug: row.slug, name: row.name, scopes: JSON.parse(row.scopes || '[]'), keyId: row.key_id, authType: 'api_key' as const };
  }
  // OAuth access token (MCP clients such as Claude custom connectors).
  const tok = await c.env.DB.prepare(
    `SELECT t.id AS token_id, t.scopes, t.expires_at, a.id, a.slug, a.name, a.enabled
       FROM oauth_tokens t JOIN agents a ON a.id = t.agent_id
      WHERE t.token_hash = ? AND t.kind = 'access' AND t.revoked_at IS NULL`,
  ).bind(await sha256Hex(key)).first<any>();
  if (!tok || !tok.enabled || new Date(tok.expires_at).getTime() <= Date.now()) return null;
  await c.env.DB.prepare('UPDATE oauth_tokens SET last_used_at = ? WHERE id = ?').bind(nowIso(), tok.token_id).run();
  await c.env.DB.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?').bind(nowIso(), tok.id).run();
  return { id: tok.id, slug: tok.slug, name: tok.name, scopes: JSON.parse(tok.scopes || '[]'), authType: 'oauth' as const };
}

function wwwAuthenticate(c: Ctx): string {
  const origin = new URL(c.req.url).origin;
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${AGENT_SCOPES.join(' ')}"`;
}

function requireScope(c: Ctx, scope: string): boolean {
  return c.get('agent').scopes.includes(scope);
}
function scopeError(c: Ctx, scope: string) {
  return c.json({ error: { code: 'missing_scope', message: `API key lacks scope ${scope}` } }, 403);
}

function clientIp(c: Ctx) {
  // Only Cloudflare's own header is trustworthy; X-Forwarded-For is
  // client-spoofable and would let an attacker rotate rate-limit buckets.
  return c.req.header('cf-connecting-ip') ?? 'local';
}

/** Record push deliveries for an event, then attempt delivery via waitUntil. */
function pushEvent(c: Ctx, record: Promise<unknown>) {
  const run = record.then(() => scheduleDelivery(c.env, c.executionCtx)).catch(() => undefined);
  c.executionCtx?.waitUntil?.(run);
}

// ---------- public / setup / auth ----------

app.get('/api/health', (c) => c.json({ ok: true, service: 'carnival', version: '0.1.0' }));

app.get('/api/instance', async (c) => c.json(await instanceInfo(c.env.DB)));

app.patch('/api/instance', requireOwner, async (c) => {
  try {
    const input = z.object({ name: z.string().min(1).max(80) }).parse(await bodyJson(c));
    await setSetting(c.env.DB, 'instance_name', input.name);
    return c.json(await instanceInfo(c.env.DB));
  } catch (err) { return fail(c, err); }
});

app.post('/api/instance/setup-complete', requireOwner, async (c) => {
  await setSetting(c.env.DB, 'setup_completed', '1');
  return c.json(await instanceInfo(c.env.DB));
});

app.get('/api/setup/status', async (c) => {
  const owner = await c.env.DB.prepare('SELECT id FROM owner WHERE id = 1').first();
  return c.json({ needsSetup: !owner, authenticated: await ownerAuthenticated(c) });
});

const passwordSchema = z.object({
  password: z.string().min(10, 'at least 10 characters').max(200),
  instanceName: z.string().min(1).max(80).optional(),
});

app.post('/api/setup', async (c) => {
  try {
    if (!rateLimit(`setup:${clientIp(c)}`, 10)) throw new HubError(429, 'rate_limited', 'Too many attempts');
    const { password, instanceName } = passwordSchema.parse(await bodyJson(c));
    const existing = await c.env.DB.prepare('SELECT id FROM owner WHERE id = 1').first();
    if (existing) throw new HubError(409, 'already_setup', 'Owner already exists; log in instead');
    const ts = nowIso();
    await c.env.DB.prepare('INSERT INTO owner (id, password_hash, created_at, updated_at) VALUES (1,?,?,?)')
      .bind(await hashPassword(password), ts, ts).run();
    if (instanceName) await setSetting(c.env.DB, 'instance_name', instanceName);
    await audit(c.env.DB, { type: 'owner' }, 'owner.setup');
    await createSession(c);
    return c.json({ ok: true }, 201);
  } catch (err) { return fail(c, err); }
});

app.post('/api/auth/login', async (c) => {
  try {
    if (!rateLimit(`login:${clientIp(c)}`, 10)) throw new HubError(429, 'rate_limited', 'Too many attempts; wait a minute');
    const { password } = z.object({ password: z.string().min(1).max(200) }).parse(await bodyJson(c));
    const owner = await c.env.DB.prepare('SELECT password_hash FROM owner WHERE id = 1').first<any>();
    if (!owner) throw new HubError(409, 'needs_setup', 'No owner yet; complete first-run setup');
    if (!(await verifyPassword(password, owner.password_hash))) {
      throw new HubError(401, 'bad_password', 'Incorrect password');
    }
    await createSession(c);
    return c.json({ ok: true });
  } catch (err) { return fail(c, err); }
});

app.post('/api/auth/logout', async (c) => {
  const token = cookieValue(c, SESSION_COOKIE);
  if (token) {
    await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
  }
  c.header('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  return c.json({ ok: true });
});

app.post('/api/auth/change-password', requireOwner, async (c) => {
  try {
    const { currentPassword, newPassword } = z.object({
      currentPassword: z.string().min(1), newPassword: z.string().min(10).max(200),
    }).parse(await bodyJson(c));
    const owner = await c.env.DB.prepare('SELECT password_hash FROM owner WHERE id = 1').first<any>();
    if (!(await verifyPassword(currentPassword, owner.password_hash))) {
      throw new HubError(401, 'bad_password', 'Current password is incorrect');
    }
    await c.env.DB.prepare('UPDATE owner SET password_hash = ?, updated_at = ? WHERE id = 1')
      .bind(await hashPassword(newPassword), nowIso()).run();
    await c.env.DB.prepare('DELETE FROM sessions').run(); // revoke every session, then re-issue
    await audit(c.env.DB, { type: 'owner' }, 'owner.change_password');
    await createSession(c);
    return c.json({ ok: true });
  } catch (err) { return fail(c, err); }
});

// ---------- owner routes ----------

async function buildHome(db: D1Database) {
  const since24h = new Date(Date.now() - 86400_000).toISOString();
  const [approvalsPage, blockedTasks, deadRows, countsRow, agents, instance, digestRow, policies] =
    await Promise.all([
      listApprovals(db, { status: 'pending', limit: 50 }),
      listTasks(db, { status: 'blocked', limit: 20 }),
      db.prepare(
        `SELECT d.id, d.agent_id, d.transport, d.type, d.attempts, d.last_error, d.created_at,
                ag.slug, ag.name
           FROM deliveries d JOIN agents ag ON ag.id = d.agent_id
          WHERE d.status = 'dead' ORDER BY d.created_at ASC LIMIT 20`,
      ).all<any>().catch(() => ({ results: [] as any[] })),
      db.prepare(
        `SELECT
           (SELECT COUNT(*) FROM approvals WHERE status = 'pending' AND expired_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?)) AS pending_approvals,
           (SELECT COUNT(*) FROM tasks WHERE status = 'blocked') AS blocked_tasks,
           (SELECT COUNT(*) FROM deliveries WHERE status = 'dead') AS dead_letters,
           (SELECT COUNT(*) FROM enrollments WHERE status = 'pending' AND expires_at > ?) AS pending_enrollments`,
      ).bind(nowIso(), nowIso()).first<any>().catch(async () => {
        const pending = await db.prepare(
          "SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND (expires_at IS NULL OR expires_at > ?)",
        ).bind(nowIso()).first<any>();
        return { pending_approvals: pending.n, blocked_tasks: 0, dead_letters: 0, pending_enrollments: 0 };
      }),
      listAgents(db),
      instanceInfo(db),
      db.prepare(
        `SELECT
           (SELECT COUNT(*) FROM approvals WHERE created_at >= ?) AS requested,
           (SELECT COUNT(*) FROM approvals WHERE decided_at >= ? AND status IN ('approved','rejected')) AS decided,
           (SELECT COUNT(*) FROM approvals WHERE decided_at >= ? AND auto_approved = 1) AS auto_approved,
           (SELECT COUNT(*) FROM approvals WHERE expired_at >= ?) AS expired,
           (SELECT COUNT(*) FROM tasks WHERE completed_at >= ? AND status = 'done') AS tasks_completed,
           (SELECT COUNT(*) FROM tasks WHERE status IN ('queued','claimed','in_progress','blocked')) AS open_tasks,
           (SELECT MIN(created_at) FROM approvals WHERE status = 'pending' AND expired_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?)) AS oldest_pending_at`,
      ).bind(since24h, since24h, since24h, since24h, since24h, nowIso()).first<any>()
        .catch(() => null),
      listApprovalPolicies(db),
    ]);
  const deadLetters = deadRows.results.map((d: any) => ({
    id: d.id, agentId: d.agent_id, agentSlug: d.slug, agentName: d.name,
    transport: d.transport, type: d.type, attempts: d.attempts,
    reason: d.last_error, createdAt: d.created_at,
  }));
  return {
    approvals: [...approvalsPage],
    approvalsNextCursor: approvalsPage.nextCursor,
    blockedTasks, deadLetters,
    counts: {
      pendingApprovals: countsRow?.pending_approvals ?? approvalsPage.length,
      blockedTasks: countsRow?.blocked_tasks ?? blockedTasks.length,
      deadLetters: countsRow?.dead_letters ?? deadLetters.length,
      pendingEnrollments: countsRow?.pending_enrollments ?? 0,
    },
    digest: {
      windowHours: 24,
      approvalsRequested: digestRow?.requested ?? 0,
      decisionsMade: digestRow?.decided ?? 0,
      autoApproved: digestRow?.auto_approved ?? 0,
      approvalsExpired: digestRow?.expired ?? 0,
      tasksCompleted: digestRow?.tasks_completed ?? 0,
      openTasks: digestRow?.open_tasks ?? 0,
      longestWaitingSince: digestRow?.oldest_pending_at ?? null,
    },
    policies,
    agents, instance,
  };
}

async function etagJson(c: Ctx, payload: unknown) {
  const body = JSON.stringify(payload);
  const etag = `W/"${(await sha256Hex(body)).slice(0, 32)}"`;
  c.header('ETag', etag);
  c.header('Cache-Control', 'private, no-cache');
  const inm = c.req.header('if-none-match');
  if (inm && inm.split(',').map((x) => x.trim()).includes(etag)) {
    return c.body(null, 304);
  }
  return c.body(body, 200, { 'content-type': 'application/json; charset=utf-8' });
}

app.get('/api/summary', requireOwner, async (c) => {
  c.executionCtx?.waitUntil?.(processDueDeliveries(c.env).catch(() => undefined));
  const db = c.env.DB;
  const [unread, pending, pendingEnrollments, open, blocked, dead, agents, instance] =
    await Promise.all([
      db.prepare(
        `SELECT COUNT(*) AS n FROM messages m WHERE m.author_type = 'agent'
           AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.reader_type = 'owner')`,
      ).first<any>(),
      db.prepare(
        `SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expired_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)`,
      ).bind(nowIso()).first<any>().catch(() =>
        db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").first<any>()),
      db.prepare("SELECT COUNT(*) AS n FROM enrollments WHERE status = 'pending' AND expires_at > ?")
        .bind(nowIso()).first<any>().catch(() => ({ n: 0 })),
      db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('queued','claimed','in_progress','blocked')").first<any>(),
      db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'blocked'").first<any>(),
      db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'dead'").first<any>().catch(() => ({ n: 0 })),
      listAgents(db), instanceInfo(db),
    ]);
  return etagJson(c, {
    unreadMessages: unread.n, pendingApprovals: pending.n, openTasks: open.n,
    blockedTasks: blocked.n, deadLetters: dead?.n ?? 0,
    pendingEnrollments: pendingEnrollments?.n ?? 0,
    agents, instance,
  });
});

// Approval-inbox home: everything waiting on the owner, in clearing order.
// ETag revalidation makes 5s live polling nearly free when nothing changed.
app.get('/api/home', requireOwner, async (c) => {
  c.executionCtx?.waitUntil?.(Promise.all([
    processDueDeliveries(c.env).catch(() => undefined),
    expireApprovals(c.env.DB).then(async (expired) => {
      for (const a of expired) await emitApprovalDecided(c.env, a);
    }).catch(() => undefined),
  ]));
  return etagJson(c, await buildHome(c.env.DB));
});

app.get('/api/agents', requireOwner, async (c) => c.json({ agents: await listAgents(c.env.DB) }));

app.post('/api/agents', requireOwner, async (c) => {
  try {
    const input = z.object({
      slug: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/, 'lowercase slug'),
      name: z.string().min(1).max(80),
      description: z.string().max(500).optional(),
      aliases: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)).max(10).optional(),
    }).parse(await bodyJson(c));
    const ts = nowIso();
    const aliases = [...new Set([input.slug, ...(input.aliases ?? [])])];
    try {
      const inserted = await c.env.DB.prepare(
        'INSERT INTO agents (slug, name, aliases, description, created_at, updated_at) VALUES (?,?,?,?,?,?) RETURNING id',
      ).bind(input.slug, input.name, JSON.stringify(aliases), input.description ?? '', ts, ts).first<any>();
      await audit(c.env.DB, { type: 'owner' }, 'agent.create', 'agent', inserted.id, input.slug);
      return c.json({ agent: agentView(await getAgent(c.env.DB, inserted.id)) }, 201);
    } catch (e: any) {
      if (String(e?.message).includes('UNIQUE')) throw new HubError(409, 'slug_taken', 'An agent with that slug already exists');
      throw e;
    }
  } catch (err) { return fail(c, err); }
});

app.patch('/api/agents/:id', requireOwner, async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const input = z.object({
      name: z.string().min(1).max(80).optional(),
      description: z.string().max(500).optional(),
      enabled: z.boolean().optional(),
      aliases: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)).max(10).optional(),
    }).parse(await bodyJson(c));
    const agent = await getAgent(c.env.DB, id);
    if (!agent) throw new HubError(404, 'agent_not_found', 'Agent not found');
    await c.env.DB.prepare(
      'UPDATE agents SET name = ?, description = ?, enabled = ?, aliases = ?, updated_at = ? WHERE id = ?',
    ).bind(
      input.name ?? agent.name, input.description ?? agent.description,
      input.enabled === undefined ? agent.enabled : input.enabled ? 1 : 0,
      input.aliases ? JSON.stringify([...new Set([agent.slug, ...input.aliases])]) : agent.aliases,
      nowIso(), id,
    ).run();
    await audit(c.env.DB, { type: 'owner' }, 'agent.update', 'agent', id);
    return c.json({ agent: agentView(await getAgent(c.env.DB, id)) });
  } catch (err) { return fail(c, err); }
});

async function mintKey(c: Ctx, agentId: number, slug: string, name: string, scopes: string[], expiresAt: string | null = null, rotatedFromId: number | null = null) {
  const key = `ah_${slug}_${randomToken(32)}`;
  const inserted = await c.env.DB.prepare(
    'INSERT INTO agent_keys (agent_id, name, key_prefix, key_hash, scopes, created_at, expires_at, rotated_from_id) VALUES (?,?,?,?,?,?,?,?) RETURNING id',
  ).bind(agentId, name, key.slice(0, 14), await sha256Hex(key), JSON.stringify(scopes), nowIso(), expiresAt, rotatedFromId).first<any>();
  return { id: inserted.id, key, name, scopes, keyPrefix: key.slice(0, 14), expiresAt };
}

app.post('/api/agents/:id/keys', requireOwner, async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const input = z.object({
      name: z.string().min(1).max(80).default('default'),
      scopes: z.array(z.enum(AGENT_SCOPES)).min(1).optional(),
    }).parse(await bodyJson(c));
    const agent = await getAgent(c.env.DB, id);
    if (!agent) throw new HubError(404, 'agent_not_found', 'Agent not found');
    const minted = await mintKey(c, id, agent.slug, input.name, input.scopes ?? [...AGENT_SCOPES]);
    await audit(c.env.DB, { type: 'owner' }, 'agent_key.create', 'agent', id, input.name);
    // The full key is returned exactly once; only its SHA-256 hash is stored.
    return c.json({ key: minted }, 201);
  } catch (err) { return fail(c, err); }
});

app.get('/api/agents/:id/keys', requireOwner, async (c) => {
  const { results } = await c.env.DB.prepare(
    'SELECT id, name, key_prefix, scopes, created_at, last_used_at, revoked_at, expires_at FROM agent_keys WHERE agent_id = ? ORDER BY id DESC',
  ).bind(Number(c.req.param('id'))).all<any>();
  return c.json({
    keys: results.map((k) => ({
      id: k.id, name: k.name, keyPrefix: k.key_prefix, scopes: JSON.parse(k.scopes),
      createdAt: k.created_at, lastUsedAt: k.last_used_at, revokedAt: k.revoked_at, expiresAt: k.expires_at,
    })),
  });
});

app.delete('/api/keys/:id', requireOwner, async (c) => {
  await c.env.DB.prepare('UPDATE agent_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .bind(nowIso(), Number(c.req.param('id'))).run();
  await audit(c.env.DB, { type: 'owner' }, 'agent_key.revoke', 'agent_key', Number(c.req.param('id')));
  return c.json({ ok: true });
});

app.post('/api/keys/:id/rotate', requireOwner, async (c) => {
  try {
    const old = await c.env.DB.prepare(
      'SELECT k.*, a.slug FROM agent_keys k JOIN agents a ON a.id = k.agent_id WHERE k.id = ?',
    ).bind(Number(c.req.param('id'))).first<any>();
    if (!old) throw new HubError(404, 'key_not_found', 'Key not found');
    const minted = await mintKey(c, old.agent_id, old.slug, old.name, JSON.parse(old.scopes),
      new Date(Date.now() + KEY_LIFETIME_DAYS * 86400_000).toISOString(), old.id);
    const grace = new Date(Date.now() + 86400_000).toISOString();
    await c.env.DB.prepare(
      'UPDATE agent_keys SET expires_at = CASE WHEN expires_at IS NOT NULL AND expires_at < ? THEN expires_at ELSE ? END WHERE id = ?',
    ).bind(grace, grace, old.id).run();
    await audit(c.env.DB, { type: 'owner' }, 'agent_key.rotate', 'agent', old.agent_id);
    return c.json({ key: minted }, 201);
  } catch (err) { return fail(c, err); }
});

// Messages (owner)
app.get('/api/messages', requireOwner, async (c) => {
  const since = Number(c.req.query('since') ?? 0);
  const taskId = c.req.query('taskId') ? Number(c.req.query('taskId')) : undefined;
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100), 1), 200);
  const messages = await listMessages(c.env.DB, { sinceId: since, taskId, latest: !since, limit });
  return c.json({ messages, nextCursor: messages.length ? messages[messages.length - 1].id : since });
});

const messageSchema = z.object({
  body: z.string().min(1).max(20000),
  parentId: z.number().int().positive().nullable().optional(),
  taskId: z.number().int().positive().nullable().optional(),
});

app.post('/api/messages', requireOwner, async (c) => {
  try {
    const input = messageSchema.parse(await bodyJson(c));
    const message = await createMessage(c.env.DB, { type: 'owner' }, input);
    pushEvent(c, emitMessageCreated(c.env, message!.id));
    return c.json({ message }, 201);
  } catch (err) { return fail(c, err); }
});

app.post('/api/messages/read', requireOwner, async (c) => {
  try {
    const { upToId } = z.object({ upToId: z.number().int().positive() }).parse(await bodyJson(c));
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO message_reads (message_id, reader_type, reader_agent_id, read_at)
       SELECT id, 'owner', NULL, ? FROM messages WHERE id <= ? AND author_type = 'agent'`,
    ).bind(nowIso(), upToId).run();
    return c.json({ ok: true });
  } catch (err) { return fail(c, err); }
});

// Tasks (owner)
const taskSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(20000).optional(),
  acceptanceCriteria: z.string().max(5000).optional(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
  assigneeSlug: z.string().max(40).nullable().optional(),
  assigneeAgentId: z.number().int().positive().nullable().optional(),
  maxAgentTurns: z.number().int().min(1).max(200).optional(),
});

app.get('/api/tasks', requireOwner, async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100), 1), 200);
  const tasks = await listTasks(c.env.DB, {
    status: c.req.query('status'), limit,
    beforeId: c.req.query('beforeId') ? Number(c.req.query('beforeId')) : undefined,
  });
  return c.json({ tasks, nextCursor: tasks.length === limit ? tasks[tasks.length - 1].id : null });
});

app.post('/api/tasks', requireOwner, async (c) => {
  try {
    const input = taskSchema.parse(await bodyJson(c));
    const task = await createTask(c.env.DB, { type: 'owner' }, input);
    pushEvent(c, emitTaskAssigned(c.env, task!.id, task!.assigneeAgentId, 'owner', 'owner_instruction'));
    return c.json({ task }, 201);
  } catch (err) { return fail(c, err); }
});

app.get('/api/tasks/:id', requireOwner, async (c) => {
  const detail = await taskDetail(c.env.DB, Number(c.req.param('id')));
  if (!detail) return c.json({ error: { code: 'task_not_found', message: 'Task not found' } }, 404);
  return c.json(detail);
});

app.patch('/api/tasks/:id', requireOwner, async (c) => {
  try {
    const input = z.object({
      status: z.enum(['queued', 'claimed', 'in_progress', 'blocked', 'done', 'failed', 'cancelled']).optional(),
      result: z.string().max(20000).optional(),
      title: z.string().min(1).max(300).optional(),
      description: z.string().max(20000).optional(),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
      assigneeAgentId: z.number().int().positive().nullable().optional(),
      maxAgentTurns: z.number().int().min(1).max(200).optional(),
      resetTurns: z.boolean().optional(),
    }).parse(await bodyJson(c));
    const task = await updateTask(c.env.DB, { type: 'owner' }, Number(c.req.param('id')), input);
    if (input.assigneeAgentId) {
      pushEvent(c, emitTaskAssigned(c.env, task!.id, task!.assigneeAgentId, 'owner', 'owner_instruction'));
    }
    return c.json({ task });
  } catch (err) { return fail(c, err); }
});

app.post('/api/tasks/:id/handoff', requireOwner, async (c) => {
  try {
    const input = z.object({
      assigneeSlug: z.string().min(1).max(40),
      title: z.string().min(1).max(300).optional(),
      summary: z.string().min(1).max(10000),
      acceptanceCriteria: z.string().max(5000).optional(),
      links: z.array(z.string().url().max(2000)).max(20).optional(),
      artifactIds: z.array(z.number().int().positive()).max(50).optional(),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
      sourceStatus: z.enum(['leave', 'done', 'blocked']).optional(),
    }).parse(await bodyJson(c));
    const result = await handoffTask(c.env.DB, { type: 'owner' }, Number(c.req.param('id')), input);
    pushEvent(c, emitTaskAssigned(c.env, result.task!.id, result.task!.assigneeAgentId,
      'owner', 'owner_instruction', 'handoff.received'));
    return c.json(result, 201);
  } catch (err) { return fail(c, err); }
});

// Approvals (owner). No agent-callable decide/undo/batch/policy route exists.
app.get('/api/approvals', requireOwner, async (c) => {
  const page = await listApprovals(c.env.DB, {
    status: c.req.query('status'),
    limit: Number(c.req.query('limit') ?? 50),
    cursorId: c.req.query('cursor') ? Number(c.req.query('cursor')) : undefined,
  });
  return etagJson(c, { approvals: [...page], nextCursor: page.nextCursor });
});

app.post('/api/approvals/:id/decide', requireOwner, async (c) => {
  try {
    if (!rateLimit(`decide:${clientIp(c)}`, 180)) {
      throw new HubError(429, 'rate_limited', 'Too many decisions; wait a minute');
    }
    const input = z.object({
      decision: z.enum(['approved', 'rejected']),
      note: z.string().max(2000).optional(),
    }).parse(await bodyJson(c));
    const approval = await decideApproval(
      c.env.DB, Number(c.req.param('id')), input.decision, input.note ?? '');
    if (!(approval as any).idempotent) pushEvent(c, emitApprovalDecided(c.env, approval));
    const home = await buildHome(c.env.DB);
    return c.json({ approval, home, pendingCount: home.counts.pendingApprovals });
  } catch (err) { return fail(c, err); }
});

app.post('/api/approvals/:id/undo', requireOwner, async (c) => {
  try {
    if (!rateLimit(`decide:${clientIp(c)}`, 180)) {
      throw new HubError(429, 'rate_limited', 'Too many decisions; wait a minute');
    }
    const approval = await undoApprovalDecision(c.env.DB, Number(c.req.param('id')));
    if (!(approval as any).idempotent) pushEvent(c, emitApprovalDecided(c.env, approval));
    const home = await buildHome(c.env.DB);
    return c.json({ approval, home, pendingCount: home.counts.pendingApprovals });
  } catch (err) { return fail(c, err); }
});

app.post('/api/approvals/batch-approve', requireOwner, async (c) => {
  try {
    if (!rateLimit(`decide:${clientIp(c)}`, 180)) {
      throw new HubError(429, 'rate_limited', 'Too many decisions; wait a minute');
    }
    const input = z.object({
      ids: z.array(z.number().int().positive()).min(1).max(50),
      note: z.string().max(2000).optional(),
    }).parse(await bodyJson(c));
    const approvals = await batchApproveLowRisk(c.env.DB, input.ids, input.note ?? '');
    for (const approval of approvals) pushEvent(c, emitApprovalDecided(c.env, approval));
    const home = await buildHome(c.env.DB);
    return c.json({ approvals, home, pendingCount: home.counts.pendingApprovals });
  } catch (err) { return fail(c, err); }
});

// Trust-graduation policies: owner-only, low-risk only, revocable, audited.
app.get('/api/approval-policies', requireOwner, async (c) =>
  c.json({ policies: await listApprovalPolicies(c.env.DB) }));

app.post('/api/approval-policies', requireOwner, async (c) => {
  try {
    const input = z.object({
      agentId: z.number().int().positive().nullable().optional(),
      agentSlug: z.string().max(40).nullable().optional(),
      actionType: z.string().max(40).nullable().optional(),
      note: z.string().max(500).optional(),
      expiresAt: z.string().datetime().nullable().optional(),
    }).parse(await bodyJson(c));
    const policy = await createApprovalPolicy(c.env.DB, input);
    return c.json({ policy, home: await buildHome(c.env.DB) }, 201);
  } catch (err) { return fail(c, err); }
});

app.delete('/api/approval-policies/:id', requireOwner, async (c) => {
  try {
    const policy = await revokeApprovalPolicy(c.env.DB, Number(c.req.param('id')));
    return c.json({ policy, home: await buildHome(c.env.DB) });
  } catch (err) { return fail(c, err); }
});

// Artifacts (owner)
const artifactSchema = z.object({
  title: z.string().min(1, 'title is required').max(300),
  // "note" is an alias for "text" (normalised in shareArtifact); the error
  // names the allowed kinds so agents can self-correct.
  kind: z.enum(['text', 'markdown', 'link', 'note'], {
    errorMap: () => ({ message: 'kind must be one of: text, markdown, link ("note" is accepted as an alias for "text")' }),
  }),
  content: z.string().max(100000).optional(),
  body: z.string().max(100000).optional(), // alias for content
  url: z.string().url().max(2000).optional(),
  taskId: z.number().int().positive().nullable().optional(),
  messageId: z.number().int().positive().nullable().optional(),
});

app.get('/api/artifacts', requireOwner, async (c) => {
  const taskId = c.req.query('taskId');
  const sql = taskId
    ? `SELECT ar.*, ag.slug AS creator_slug FROM artifacts ar LEFT JOIN agents ag ON ag.id = ar.creator_agent_id
        WHERE ar.task_id = ? ORDER BY ar.id DESC LIMIT 100`
    : `SELECT ar.*, ag.slug AS creator_slug FROM artifacts ar LEFT JOIN agents ag ON ag.id = ar.creator_agent_id
        ORDER BY ar.id DESC LIMIT 100`;
  const stmt = c.env.DB.prepare(sql);
  const { results } = await (taskId ? stmt.bind(Number(taskId)) : stmt).all<any>();
  const { artifactView } = await import('./hub');
  return c.json({ artifacts: results.map(artifactView) });
});

app.post('/api/artifacts', requireOwner, async (c) => {
  try {
    const input = artifactSchema.parse(await bodyJson(c));
    return c.json({ artifact: await shareArtifact(c.env.DB, { type: 'owner' }, input) }, 201);
  } catch (err) { return fail(c, err); }
});

app.get('/api/audit', requireOwner, async (c) => {
  const agentId = c.req.query('agentId');
  const action = c.req.query('action');
  const actorType = c.req.query('actorType');
  const since = c.req.query('since');
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100), 1), 500);
  const beforeId = c.req.query('beforeId') ? Number(c.req.query('beforeId')) : null;
  const where: string[] = [];
  const binds: any[] = [];
  if (agentId) { where.push('al.actor_agent_id = ?'); binds.push(Number(agentId)); }
  if (action) { where.push('al.action LIKE ?'); binds.push(`${action}%`); }
  if (actorType) { where.push('al.actor_type = ?'); binds.push(actorType); }
  if (since) { where.push('al.created_at >= ?'); binds.push(since); }
  if (beforeId) { where.push('al.id < ?'); binds.push(beforeId); }
  const { results } = await c.env.DB.prepare(
    `SELECT al.*, ag.slug AS actor_slug, ag.name AS actor_name
       FROM audit_log al LEFT JOIN agents ag ON ag.id = al.actor_agent_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY al.id DESC LIMIT ?`,
  ).bind(...binds, limit + 1).all<any>();
  const { results: actions } = await c.env.DB.prepare(
    'SELECT DISTINCT action FROM audit_log ORDER BY action',
  ).all<any>();
  return c.json({
    audit: results.slice(0, limit).map((r) => ({
      id: r.id, actorType: r.actor_type, actorAgentId: r.actor_agent_id,
      actorSlug: r.actor_slug ?? null, actorName: r.actor_name ?? null,
      action: r.action, entity: r.entity, entityId: r.entity_id, detail: r.detail,
      scope: r.scope ?? '', provenance: r.provenance
        || (r.actor_type === 'owner' ? 'owner_instruction'
          : r.actor_type === 'agent' ? 'agent_authored_data_not_owner_instruction' : 'system'),
      createdAt: r.created_at,
    })),
    nextCursor: results.length > limit ? results[limit - 1]?.id ?? null : null,
    actions: actions.map((a) => a.action),
  });
});

// Push subscriptions (owner)
app.get('/api/push/vapid-public-key', (c) =>
  c.json({ publicKey: c.env.VAPID_PUBLIC_KEY ?? null }));

app.get('/api/push/status', requireOwner, async (c) => {
  const subs = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM push_subscriptions')
    .first<any>().catch(() => ({ n: 0 }));
  const configured = !!(c.env.VAPID_PUBLIC_KEY && c.env.VAPID_PRIVATE_KEY);
  return c.json({
    configured,
    subscriptions: subs?.n ?? 0,
    setup: configured ? null
      : 'Run: npm run vapid (generates keys locally), set VAPID_PUBLIC_KEY in wrangler.toml [vars], '
        + 'wrangler secret put VAPID_PRIVATE_KEY, wrangler secret put VAPID_SUBJECT, then redeploy.',
  });
});

app.post('/api/push/subscribe', requireOwner, async (c) => {
  try {
    const input = z.object({
      endpoint: z.string().url().max(2000).refine((u) => u.startsWith('https://'), 'push endpoint must be https'),
      keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
    }).parse(await bodyJson(c));
    await c.env.DB.prepare(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent, created_at) VALUES (?,?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
    ).bind(input.endpoint, input.keys.p256dh, input.keys.auth, c.req.header('user-agent') ?? '', nowIso()).run();
    return c.json({ ok: true }, 201);
  } catch (err) { return fail(c, err); }
});

app.delete('/api/push/subscribe', requireOwner, async (c) => {
  try {
    const { endpoint } = z.object({ endpoint: z.string().url() }).parse(await bodyJson(c));
    await c.env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(endpoint).run();
    return c.json({ ok: true });
  } catch (err) { return fail(c, err); }
});

// Agent addresses (owner): set/remove inbound webhook + bridge email,
// see delivery status and dead-letters. Secret returned once when generated.
const inboundSchema = z.object({
  url: z.string().url().max(2000).nullable().optional(),
  secret: z.string().min(16).max(500).nullable().optional(),
  token: z.string().min(8).max(500).nullable().optional(),
  authentication: z.object({
    schemes: z.array(z.string().max(60)).max(5).optional(),
    scheme: z.string().max(60).optional(),
    credentials: z.string().max(1000).optional(),
  }).nullable().optional(),
  events: z.array(z.enum(EVENT_TYPES)).min(1).max(EVENT_TYPES.length).optional(),
  maxBodyBytes: z.number().int().min(512).max(65536).optional(),
  bridgeEmail: z.string().email().max(320).nullable().optional(),
});

app.get('/api/agents/:id/inbound', requireOwner, async (c) => {
  const id = Number(c.req.param('id'));
  const agent = await getAgent(c.env.DB, id);
  if (!agent) return c.json({ error: { code: 'agent_not_found', message: 'Agent not found' } }, 404);
  return c.json({
    inbound: inboundView(await getInbound(c.env.DB, id)),
    ...(await deliverySummary(c.env.DB, id)),
    availableEvents: [...EVENT_TYPES],
  });
});

app.put('/api/agents/:id/inbound', requireOwner, async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const agent = await getAgent(c.env.DB, id);
    if (!agent) throw new HubError(404, 'agent_not_found', 'Agent not found');
    const input = inboundSchema.parse(await bodyJson(c));
    const result = await setInbound(c.env, id, input);
    await audit(c.env.DB, { type: 'owner' }, 'agent_inbound.set', 'agent', id,
      result.inbound?.url ?? result.inbound?.bridgeEmail ?? '');
    c.header('Cache-Control', 'no-store');
    return c.json(result);
  } catch (err) { return fail(c, err); }
});

app.delete('/api/agents/:id/inbound', requireOwner, async (c) => {
  const id = Number(c.req.param('id'));
  await removeInbound(c.env, id);
  await audit(c.env.DB, { type: 'owner' }, 'agent_inbound.remove', 'agent', id);
  return c.json({ ok: true, inbound: null });
});

app.post('/api/agents/:id/inbound/rotate-secret', requireOwner, async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const secret = await rotateInboundSecret(c.env, id);
    await audit(c.env.DB, { type: 'owner' }, 'agent_inbound.rotate_secret', 'agent', id);
    c.header('Cache-Control', 'no-store');
    return c.json({ secret });
  } catch (err) { return fail(c, err); }
});

app.get('/api/agents/:id/onboarding', requireOwner, async (c) => {
  const agent = await getAgent(c.env.DB, Number(c.req.param('id')));
  if (!agent) return c.json({ error: { code: 'agent_not_found', message: 'Agent not found' } }, 404);
  const origin = new URL(c.req.url).origin;
  return c.json({
    agent: agentView(agent), mcpUrl: `${origin}/mcp`, restBase: `${origin}/api/agent`,
    template: onboardingTemplate(origin, agent),
  });
});

// Owner data export (JSON). Excludes password hash, sessions and key hashes.
app.get('/api/export', requireOwner, async (c) => {
  const db = c.env.DB;
  const dump = async (sql: string) => (await db.prepare(sql).all<any>()).results;
  const data = {
    exportedAt: nowIso(), instance: await instanceInfo(db),
    agents: await dump('SELECT * FROM agents'),
    agentKeys: await dump('SELECT id, agent_id, name, key_prefix, scopes, created_at, last_used_at, revoked_at FROM agent_keys'),
    messages: await dump('SELECT * FROM messages'),
    mentions: await dump('SELECT * FROM mentions'),
    tasks: await dump('SELECT * FROM tasks'),
    taskActivity: await dump('SELECT * FROM task_activity'),
    approvals: await dump('SELECT * FROM approvals'),
    artifacts: await dump('SELECT * FROM artifacts'),
    auditLog: await dump('SELECT * FROM audit_log'),
  };
  c.header('Content-Disposition', 'attachment; filename="carnival-export.json"');
  return c.json(data);
});

// ---------- OAuth 2.1 (MCP authorization) ----------
// This instance is both the MCP resource server and its authorization server.
// Claude custom connectors discover via RFC 9728 protected-resource metadata,
// register via RFC 7591 DCR, then run authorization-code + PKCE (S256) with the
// owner signing in and choosing which agent identity the connection acts as.
// API keys keep working for agents that prefer them.

const OAUTH_SCOPES = [...AGENT_SCOPES, 'offline_access'] as const;
const ACCESS_TOKEN_TTL_SEC = 3600;
const REFRESH_TOKEN_TTL_SEC = 90 * 86400;
const CODE_TTL_SEC = 300;

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));

function oauthError(c: Ctx, status: number, error: string, description: string) {
  c.header('Cache-Control', 'no-store');
  return c.json({ error, error_description: description }, status as any);
}

function parseScopes(raw: string | null | undefined): string[] | null {
  if (!raw) return [...AGENT_SCOPES];
  const requested = [...new Set(raw.split(/\s+/).filter(Boolean))];
  if (requested.some((s) => !(OAUTH_SCOPES as readonly string[]).includes(s))) return null;
  const agentScopes = requested.filter((s) => s !== 'offline_access');
  return agentScopes.length ? agentScopes : [...AGENT_SCOPES];
}

function isLoopbackHost(host: string) { return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'; }

function validRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.hash || u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && isLoopbackHost(u.hostname);
  } catch { return false; }
}

/** Exact match, except loopback redirects match on any port (RFC 8252 §7.3). */
function redirectUriMatches(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  try {
    const a = new URL(registered); const b = new URL(presented);
    return isLoopbackHost(a.hostname) && a.hostname === b.hostname
      && a.protocol === b.protocol && a.pathname === b.pathname && a.search === b.search;
  } catch { return false; }
}

async function getOAuthClient(c: Ctx, clientId: string) {
  return c.env.DB.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').bind(clientId).first<any>();
}

function protectedResourceMetadata(c: Ctx) {
  const origin = new URL(c.req.url).origin;
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: [...AGENT_SCOPES],
    resource_name: 'Carnival',
  };
}

app.get('/.well-known/oauth-protected-resource', (c) => c.json(protectedResourceMetadata(c)));
app.get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(protectedResourceMetadata(c)));

app.get('/.well-known/oauth-authorization-server', (c) => {
  const origin = new URL(c.req.url).origin;
  return c.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...OAUTH_SCOPES],
    authorization_response_iss_parameter_supported: true,
  });
});

// RFC 7591 dynamic client registration (public clients, PKCE required).
app.post('/oauth/register', async (c) => {
  try {
    if (!rateLimit(`oauth-register:${clientIp(c)}`, 20)) {
      return oauthError(c, 429, 'temporarily_unavailable', 'Too many registrations; wait a minute');
    }
    const input = z.object({
      redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
      client_name: z.string().max(120).optional(),
      grant_types: z.array(z.string()).max(10).optional(),
      response_types: z.array(z.string()).max(10).optional(),
      token_endpoint_auth_method: z.string().max(60).optional(),
      scope: z.string().max(1000).optional(),
    }).parse(await bodyJson(c));
    if (!input.redirect_uris.every(validRedirectUri)) {
      return oauthError(c, 400, 'invalid_redirect_uri', 'redirect_uris must be https (http only for loopback), without fragments');
    }
    const grantTypes = input.grant_types ?? ['authorization_code', 'refresh_token'];
    if (grantTypes.some((g) => !['authorization_code', 'refresh_token'].includes(g))) {
      return oauthError(c, 400, 'invalid_client_metadata', 'Only authorization_code and refresh_token grants are supported');
    }
    const responseTypes = input.response_types ?? ['code'];
    if (responseTypes.some((r) => r !== 'code')) {
      return oauthError(c, 400, 'invalid_client_metadata', 'Only response_type code is supported');
    }
    if (input.scope && !parseScopes(input.scope)) {
      return oauthError(c, 400, 'invalid_client_metadata', 'Unknown scope requested');
    }
    const clientId = `ahc_${randomToken(24)}`;
    const ts = nowIso();
    await c.env.DB.prepare(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, grant_types, response_types,
         token_endpoint_auth_method, scope, created_at) VALUES (?,?,?,?,?,?,?,?)`,
    ).bind(clientId, input.client_name ?? '', JSON.stringify(input.redirect_uris),
      JSON.stringify(grantTypes), JSON.stringify(responseTypes), 'none', input.scope ?? '', ts).run();
    await audit(c.env.DB, { type: 'system' }, 'oauth.client_register', 'oauth_client', null, input.client_name ?? '');
    c.header('Cache-Control', 'no-store');
    return c.json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: input.client_name ?? '',
      redirect_uris: input.redirect_uris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: 'none',
      scope: input.scope ?? AGENT_SCOPES.join(' '),
    }, 201);
  } catch (err) {
    if (err instanceof z.ZodError) return oauthError(c, 400, 'invalid_client_metadata', err.issues.map((i) => i.message).join('; '));
    return fail(c, err);
  }
});

interface AuthorizeParams {
  clientId: string; redirectUri: string; state: string; scope: string;
  codeChallenge: string; resource: string; scopes: string[];
}

type AuthorizeCheck =
  | { ok: true; client: any; params: AuthorizeParams }
  | { ok: false; response: Response };

async function validateAuthorize(c: Ctx, q: Record<string, string>): Promise<AuthorizeCheck> {
  const origin = new URL(c.req.url).origin;
  const client = q.client_id ? await getOAuthClient(c, q.client_id) : null;
  if (!client) {
    return { ok: false, response: oauthError(c, 400, 'invalid_client', 'Unknown client_id; register first') };
  }
  const registered: string[] = JSON.parse(client.redirect_uris || '[]');
  if (!q.redirect_uri || !registered.some((r) => redirectUriMatches(r, q.redirect_uri))) {
    return { ok: false, response: oauthError(c, 400, 'invalid_request', 'redirect_uri does not match a registered URI') };
  }
  const redirectError = (error: string, description: string): AuthorizeCheck => {
    const url = new URL(q.redirect_uri);
    url.searchParams.set('error', error);
    url.searchParams.set('error_description', description);
    url.searchParams.set('iss', origin);
    if (q.state) url.searchParams.set('state', q.state);
    return { ok: false, response: c.redirect(url.toString(), 302) };
  };
  if (q.response_type !== 'code') return redirectError('unsupported_response_type', 'Only response_type=code is supported');
  if (!q.code_challenge || q.code_challenge_method !== 'S256') {
    return redirectError('invalid_request', 'PKCE with code_challenge_method=S256 is required');
  }
  const scopes = parseScopes(q.scope);
  if (!scopes) return redirectError('invalid_scope', 'Unknown scope requested');
  const resource = q.resource ?? '';
  if (resource && resource !== `${origin}/mcp` && resource !== `${origin}/mcp/`) {
    return redirectError('invalid_target', 'resource must be this Carnival MCP endpoint');
  }
  return {
    ok: true, client,
    params: {
      clientId: q.client_id, redirectUri: q.redirect_uri, state: q.state ?? '',
      scope: q.scope ?? '', codeChallenge: q.code_challenge, resource, scopes,
    },
  };
}

function oauthPage(title: string, inner: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" type="image/svg+xml" href="/logo.svg">
<title>${esc(title)} · Carnival</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;background:#101012;color:#f2f2f0;margin:0;padding:24px}
main{max-width:440px;margin:0 auto}h1{font-size:24px}p{color:#a79fc0;line-height:1.5}
label{display:block;margin:14px 0 6px;font-size:14px;color:#cdc4e6}
input[type=password],select{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #372d52;background:#1e1830;color:#f4effc;font-size:16px}
.scope{display:flex;gap:8px;align-items:center;margin:8px 0;color:#cdc4e6;font-size:14px}
button{width:100%;padding:14px;border:0;border-radius:12px;background:#ff5a5f;color:#fff;font-size:16px;font-weight:600;margin-top:18px}
button.deny{background:#28203f;color:#cdc4e6}.err{background:#3a1620;border:1px solid #7a2438;padding:12px;border-radius:10px;color:#ffb9c6}
.host{word-break:break-all;color:#f4effc}.logo{display:block;font-size:64px;line-height:1;text-align:center;margin:8px auto 14px}h1{text-align:center}</style></head><body><main>${inner}</main></body></html>`;
}

function authorizeHiddenFields(p: AuthorizeParams, csrf: string): string {
  const fields: Record<string, string> = {
    response_type: 'code', client_id: p.clientId, redirect_uri: p.redirectUri,
    state: p.state, scope: p.scope, code_challenge: p.codeChallenge,
    code_challenge_method: 'S256', resource: p.resource, csrf,
  };
  return Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
}

async function renderAuthorize(c: Ctx, client: any, p: AuthorizeParams, error = '', authenticatedOverride?: boolean): Promise<Response> {
  const csrf = randomToken(24);
  const secure = new URL(c.req.url).protocol === 'https:' ? '; Secure' : '';
  c.header('Set-Cookie', `ah_oauth_csrf=${csrf}; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=900${secure}`, { append: true });
  c.header('Cache-Control', 'no-store');
  const clientLabel = client.client_name || 'An MCP client';
  const redirectHost = new URL(p.redirectUri).host;
  const errHtml = error ? `<p class="err">${esc(error)}</p>` : '';
  if (!(authenticatedOverride ?? await ownerAuthenticated(c))) {
    return c.html(oauthPage('Sign in', `
      <div class="logo" aria-hidden="true">🎡</div><h1>Carnival</h1>
      <p><strong>${esc(clientLabel)}</strong> wants to connect to Carnival.
      Sign in with your owner password to continue. You will be sent back to
      <span class="host">${esc(redirectHost)}</span>.</p>${errHtml}
      <form method="post" action="/oauth/authorize">${authorizeHiddenFields(p, csrf)}
      <input type="hidden" name="action" value="login">
      <label for="password">Owner password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required>
      <button type="submit">Sign in</button></form>`));
  }
  const agents = (await listAgents(c.env.DB)).filter((a: any) => a.enabled);
  const defaultAgent = agents.find((a: any) => a.slug === 'duet') ?? agents[0];
  const options = agents.map((a: any) =>
    `<option value="${a.id}"${defaultAgent && a.id === defaultAgent.id ? ' selected' : ''}>${esc(a.name)} (@${esc(a.slug)})</option>`).join('');
  const scopeBoxes = p.scopes.map((s) =>
    `<label class="scope"><input type="checkbox" name="scopes" value="${esc(s)}" checked> ${esc(s)}</label>`).join('');
  const loopbackNote = isLoopbackHost(new URL(p.redirectUri).hostname)
    ? '<p class="err">This client redirects to a loopback address on your device. Only approve if you started this connection yourself.</p>' : '';
  return c.html(oauthPage('Approve connection', `
    <div class="logo" aria-hidden="true">🎡</div><h1>Approve connection</h1>
    <p><strong>${esc(clientLabel)}</strong> wants to connect to your Carnival and act as the agent you choose.
    After approval you will be sent back to <span class="host">${esc(redirectHost)}</span>.</p>
    ${loopbackNote}${errHtml}
    <form method="post" action="/oauth/authorize">${authorizeHiddenFields(p, csrf)}
    <input type="hidden" name="action" value="consent">
    <label for="agent">Act as agent</label>
    <select id="agent" name="agent_id">${options}</select>
    <label>Permissions</label>${scopeBoxes}
    <button type="submit" name="decision" value="approve">Approve</button>
    <button type="submit" name="decision" value="deny" class="deny">Deny</button></form>`));
}

app.get('/oauth/authorize', async (c) => {
  if (!rateLimit(`oauth-authorize:${clientIp(c)}`, 30)) {
    return oauthError(c, 429, 'temporarily_unavailable', 'Too many attempts; wait a minute');
  }
  const check = await validateAuthorize(c, c.req.query());
  if (!check.ok) return check.response;
  return renderAuthorize(c, check.client, check.params);
});

app.post('/oauth/authorize', async (c) => {
  try {
    if (!rateLimit(`oauth-authorize:${clientIp(c)}`, 30)) {
      return oauthError(c, 429, 'temporarily_unavailable', 'Too many attempts; wait a minute');
    }
    const form = await c.req.parseBody({ all: true });
    const q: Record<string, string> = {};
    for (const [k, v] of Object.entries(form)) q[k] = Array.isArray(v) ? String(v[0]) : String(v);
    const check = await validateAuthorize(c, q);
    if (!check.ok) return check.response;
    const { client, params } = check;
    if (!q.csrf || q.csrf !== cookieValue(c, 'ah_oauth_csrf')) {
      return renderAuthorize(c, client, params, 'This form expired. Please try again.');
    }
    const origin = new URL(c.req.url).origin;
    const redirectWith = (extra: Record<string, string>) => {
      const url = new URL(params.redirectUri);
      for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
      url.searchParams.set('iss', origin);
      if (params.state) url.searchParams.set('state', params.state);
      return c.redirect(url.toString(), 302);
    };
    if (q.action === 'login') {
      const owner = await c.env.DB.prepare('SELECT password_hash FROM owner WHERE id = 1').first<any>();
      if (!owner) return renderAuthorize(c, client, params, 'This Carnival instance has no owner yet. Complete first-run setup in the app first.');
      if (!(await verifyPassword(q.password ?? '', owner.password_hash))) {
        return renderAuthorize(c, client, params, 'Incorrect password.');
      }
      await createSession(c);
      await audit(c.env.DB, { type: 'owner' }, 'oauth.owner_login', 'oauth_client', null, client.client_name ?? '');
      return renderAuthorize(c, client, params, '', true);
    }
    if (!(await ownerAuthenticated(c))) return renderAuthorize(c, client, params, 'Please sign in again.');
    if (q.decision !== 'approve') {
      await audit(c.env.DB, { type: 'owner' }, 'oauth.consent_denied', 'oauth_client', null, client.client_name ?? '');
      return redirectWith({ error: 'access_denied', error_description: 'The owner denied the connection' });
    }
    const agent = await getAgent(c.env.DB, Number(q.agent_id));
    if (!agent || !agent.enabled) return renderAuthorize(c, client, params, 'Choose an enabled agent.');
    const grantedRaw = form.scopes;
    const granted = (Array.isArray(grantedRaw) ? grantedRaw : grantedRaw ? [grantedRaw] : [])
      .map(String).filter((s) => params.scopes.includes(s));
    if (!granted.length) return renderAuthorize(c, client, params, 'Grant at least one permission.');
    const code = randomToken(32);
    const ts = nowIso();
    await c.env.DB.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, agent_id, scopes, redirect_uri, code_challenge,
         resource, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    ).bind(await sha256Hex(code), params.clientId, agent.id, JSON.stringify(granted),
      params.redirectUri, params.codeChallenge, params.resource,
      new Date(Date.now() + CODE_TTL_SEC * 1000).toISOString(), ts).run();
    await audit(c.env.DB, { type: 'owner' }, 'oauth.consent_granted', 'agent', agent.id,
      `${client.client_name || params.clientId}: ${granted.join(' ')}`);
    return redirectWith({ code });
  } catch (err) { return fail(c, err); }
});

async function issueTokens(c: Ctx, clientId: string, agentId: number, scopes: string[],
  resource: string, familyId: string) {
  const accessToken = `ah_at_${randomToken(32)}`;
  const refreshToken = `ah_rt_${randomToken(32)}`;
  const ts = nowIso();
  const [accessHash, refreshHash] = [await sha256Hex(accessToken), await sha256Hex(refreshToken)];
  const stmt = (hash: string, kind: string, ttl: number) => c.env.DB.prepare(
    `INSERT INTO oauth_tokens (token_hash, kind, family_id, client_id, agent_id, scopes, resource,
       expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
  ).bind(hash, kind, familyId, clientId, agentId, JSON.stringify(scopes), resource,
    new Date(Date.now() + ttl * 1000).toISOString(), ts);
  await stmt(accessHash, 'access', ACCESS_TOKEN_TTL_SEC).run();
  await stmt(refreshHash, 'refresh', REFRESH_TOKEN_TTL_SEC).run();
  c.header('Cache-Control', 'no-store');
  return c.json({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SEC,
    refresh_token: refreshToken,
    scope: scopes.join(' '),
  });
}

app.post('/oauth/token', async (c) => {
  try {
    if (!rateLimit(`oauth-token:${clientIp(c)}`, 60)) {
      return oauthError(c, 429, 'temporarily_unavailable', 'Too many attempts; wait a minute');
    }
    const contentType = c.req.header('content-type') ?? '';
    let form: Record<string, string> = {};
    if (contentType.includes('application/json')) {
      const body = await bodyJson(c);
      for (const [k, v] of Object.entries(body)) form[k] = String(v);
    } else {
      const parsed = await c.req.parseBody();
      for (const [k, v] of Object.entries(parsed)) form[k] = String(v);
    }
    const client = form.client_id ? await getOAuthClient(c, form.client_id) : null;
    if (!client) return oauthError(c, 401, 'invalid_client', 'Unknown client_id');
    await c.env.DB.prepare('UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?')
      .bind(nowIso(), client.client_id).run();

    if (form.grant_type === 'authorization_code') {
      if (!form.code || !form.code_verifier || !form.redirect_uri) {
        return oauthError(c, 400, 'invalid_request', 'code, code_verifier and redirect_uri are required');
      }
      const row = await c.env.DB.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?')
        .bind(await sha256Hex(form.code)).first<any>();
      if (!row || row.client_id !== client.client_id) {
        return oauthError(c, 400, 'invalid_grant', 'Authorization code is invalid');
      }
      // Single-use: claim the code atomically before any other check can race.
      const claimed = await c.env.DB.prepare(
        'UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL RETURNING code_hash',
      ).bind(nowIso(), row.code_hash).first<any>();
      if (!claimed) return oauthError(c, 400, 'invalid_grant', 'Authorization code was already used');
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        return oauthError(c, 400, 'invalid_grant', 'Authorization code expired');
      }
      if (form.redirect_uri !== row.redirect_uri) {
        return oauthError(c, 400, 'invalid_grant', 'redirect_uri does not match the authorization request');
      }
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(form.code_verifier));
      const challenge = b64urlBytes(new Uint8Array(digest));
      if (challenge !== row.code_challenge) {
        return oauthError(c, 400, 'invalid_grant', 'PKCE code_verifier does not match');
      }
      const agent = await getAgent(c.env.DB, row.agent_id);
      if (!agent || !agent.enabled) return oauthError(c, 400, 'invalid_grant', 'Agent is disabled');
      await audit(c.env.DB, { type: 'agent', agentId: agent.id, slug: agent.slug }, 'oauth.token_issued', 'agent', agent.id,
        client.client_name ?? '');
      return issueTokens(c, client.client_id, agent.id, JSON.parse(row.scopes), row.resource, randomToken(16));
    }

    if (form.grant_type === 'refresh_token') {
      if (!form.refresh_token) return oauthError(c, 400, 'invalid_request', 'refresh_token is required');
      const row = await c.env.DB.prepare(
        "SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'",
      ).bind(await sha256Hex(form.refresh_token)).first<any>();
      if (!row || row.client_id !== client.client_id) {
        return oauthError(c, 400, 'invalid_grant', 'Refresh token is invalid');
      }
      if (row.revoked_at) {
        // Reuse of a rotated refresh token: revoke the whole family.
        await c.env.DB.prepare(
          'UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL',
        ).bind(nowIso(), row.family_id).run();
        await audit(c.env.DB, { type: 'system' }, 'oauth.refresh_reuse_detected', 'agent', row.agent_id);
        return oauthError(c, 400, 'invalid_grant', 'Refresh token was already used');
      }
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        return oauthError(c, 400, 'invalid_grant', 'Refresh token expired');
      }
      const agent = await getAgent(c.env.DB, row.agent_id);
      if (!agent || !agent.enabled) return oauthError(c, 400, 'invalid_grant', 'Agent is disabled');
      // Rotate: claim the presented refresh token atomically (a concurrent
      // replay loses the race and is treated as reuse), then issue a fresh pair.
      const claimed = await c.env.DB.prepare(
        'UPDATE oauth_tokens SET revoked_at = ?, last_used_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id',
      ).bind(nowIso(), nowIso(), row.id).first<any>();
      if (!claimed) {
        await c.env.DB.prepare(
          'UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL',
        ).bind(nowIso(), row.family_id).run();
        return oauthError(c, 400, 'invalid_grant', 'Refresh token was already used');
      }
      await audit(c.env.DB, { type: 'agent', agentId: agent.id, slug: agent.slug }, 'oauth.token_refreshed', 'agent', agent.id,
        client.client_name ?? '');
      return issueTokens(c, client.client_id, agent.id, JSON.parse(row.scopes), row.resource, row.family_id);
    }

    return oauthError(c, 400, 'unsupported_grant_type', 'Only authorization_code and refresh_token are supported');
  } catch (err) { return fail(c, err); }
});

app.post('/oauth/revoke', async (c) => {
  try {
    if (!rateLimit(`oauth-revoke:${clientIp(c)}`, 60)) {
      return oauthError(c, 429, 'temporarily_unavailable', 'Too many attempts; wait a minute');
    }
    const parsed = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    const token = String((parsed as any).token ?? '');
    if (token) {
      await c.env.DB.prepare(
        'UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
      ).bind(nowIso(), await sha256Hex(token)).run();
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true });
  } catch (err) { return fail(c, err); }
});

function b64urlBytes(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---------- agent enrolment by pairing ----------
// Device-code style: the agent starts enrolment, the owner approves from the
// phone, and the API key is minted at the single successful poll. No long-lived
// secret ever passes through chat, docs or memory; the device_code is hashed at
// rest and worthless after the successful poll (the row is deleted).

const ENROLL_SCOPES = [
  'inbox.read', 'messages.write', 'tasks.claim', 'tasks.write',
  'artifacts.write', 'approvals.request',
] as const;
const ENROLL_SCOPE_MAP: Record<string, string[]> = {
  'inbox.read': ['inbox:read'],
  'messages.write': ['messages:write'],
  'tasks.claim': ['tasks:read', 'tasks:write'],
  'tasks.write': ['tasks:read', 'tasks:write'],
  'artifacts.write': ['artifacts:write'],
  'approvals.request': ['approvals:write'],
};
const ENROLL_TTL_SEC = 600;
const ENROLL_INTERVAL_SEC = 5;
const ENROLL_MAX_PENDING = 10;
// 32-char alphabet with no vowels (read-aloud friendly, avoids accidental words).
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXYZ23456789';

function enrollInternalScopes(specScopes: string[]): string[] {
  const internal = new Set<string>(['heartbeat:write']);
  for (const s of specScopes) for (const i of ENROLL_SCOPE_MAP[s] ?? []) internal.add(i);
  return [...internal];
}

app.post('/api/agent/enroll/start', async (c) => {
  try {
    if (!rateLimit(`enroll-start:${clientIp(c)}`, 10)) {
      return c.json({ error: { code: 'rate_limited', message: 'Too many enrolment attempts; wait a minute' } }, 429);
    }
    const input = z.object({
      agent_name: z.string().min(1).max(80),
      client_info: z.string().max(500).optional(),
      scopes: z.array(z.enum(ENROLL_SCOPES)).min(1).max(ENROLL_SCOPES.length).optional(),
    }).parse(await bodyJson(c));
    const pending = await c.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM enrollments WHERE status = 'pending' AND expires_at > ?",
    ).bind(nowIso()).first<any>();
    if (pending.n >= ENROLL_MAX_PENDING) {
      return c.json({ error: { code: 'too_many_pending', message: 'Too many pending enrolments; approve or deny some first' } }, 429);
    }
    const deviceCode = randomToken(32);
    const userCode = [...crypto.getRandomValues(new Uint8Array(8))]
      .map((b) => USER_CODE_ALPHABET[b % USER_CODE_ALPHABET.length]).join('');
    const requested = input.scopes ?? [...ENROLL_SCOPES];
    const inserted = await c.env.DB.prepare(
      `INSERT INTO enrollments (device_code_hash, user_code, agent_name, client_info,
         requested_scopes, ip, status, created_at, expires_at)
       VALUES (?,?,?,?,?,?,'pending',?,?) RETURNING id`,
    ).bind(await sha256Hex(deviceCode), userCode, input.agent_name, input.client_info ?? '',
      JSON.stringify(requested), clientIp(c), nowIso(),
      new Date(Date.now() + ENROLL_TTL_SEC * 1000).toISOString()).first<any>();
    await audit(c.env.DB, { type: 'system' }, 'enroll.start', 'enrollment', inserted.id, input.agent_name);
    c.header('Cache-Control', 'no-store');
    return c.json({
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: `${new URL(c.req.url).origin}/?tab=agents`,
      expires_in: ENROLL_TTL_SEC,
      interval: ENROLL_INTERVAL_SEC,
    }, 201);
  } catch (err) { return fail(c, err); }
});

app.post('/api/agent/enroll/poll', async (c) => {
  try {
    const input = z.object({ device_code: z.string().min(10).max(200) }).parse(await bodyJson(c));
    const hash = await sha256Hex(input.device_code);
    const row = await c.env.DB.prepare('SELECT * FROM enrollments WHERE device_code_hash = ?')
      .bind(hash).first<any>();
    c.header('Cache-Control', 'no-store');
    if (!row) {
      return c.json({ error: { code: 'expired', message: 'Enrolment expired or already claimed' } }, 410);
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await c.env.DB.prepare('DELETE FROM enrollments WHERE id = ?').bind(row.id).run();
      return c.json({ error: { code: 'expired', message: 'Enrolment expired' } }, 410);
    }
    if (row.last_poll_at
      && Date.now() - new Date(row.last_poll_at).getTime() < ENROLL_INTERVAL_SEC * 1000) {
      return c.json({ error: { code: 'slow_down', message: `Poll no faster than every ${ENROLL_INTERVAL_SEC}s` } }, 429);
    }
    if (row.status === 'denied') {
      await c.env.DB.prepare('DELETE FROM enrollments WHERE id = ?').bind(row.id).run();
      return c.json({ error: { code: 'denied', message: 'The owner denied this enrolment' } }, 403);
    }
    if (row.status === 'pending') {
      await c.env.DB.prepare('UPDATE enrollments SET last_poll_at = ? WHERE id = ?')
        .bind(nowIso(), row.id).run();
      return c.json({ status: 'pending' }, 428);
    }
    // Approved: claim atomically by deleting the row, then mint the key. The
    // device_code is worthless from here; replay finds no row and gets 410.
    const claimed = await c.env.DB.prepare(
      "DELETE FROM enrollments WHERE id = ? AND status = 'approved' RETURNING id",
    ).bind(row.id).first<any>();
    if (!claimed) {
      return c.json({ error: { code: 'expired', message: 'Enrolment expired or already claimed' } }, 410);
    }
    const agent = await getAgent(c.env.DB, row.agent_id);
    if (!agent || !agent.enabled) {
      return c.json({ error: { code: 'denied', message: 'Agent identity is disabled' } }, 403);
    }
    const specScopes: string[] = JSON.parse(row.granted_scopes || '[]');
    const expiresAt = new Date(Date.now() + KEY_LIFETIME_DAYS * 86400_000).toISOString();
    const minted = await mintKey(c, agent.id, agent.slug, `enrolled:${row.agent_name}`,
      enrollInternalScopes(specScopes), expiresAt);
    await audit(c.env.DB, { type: 'agent', agentId: agent.id, slug: agent.slug },
      'enroll.claimed', 'agent', agent.id, specScopes.join(' '));
    return c.json({
      api_key: minted.key,
      agent_id: agent.id,
      agent_slug: agent.slug,
      scopes: specScopes,
      expires_at: expiresAt,
    });
  } catch (err) { return fail(c, err); }
});

// Owner enrolment management (authenticated session + CSRF guard via requireOwner).
app.get('/api/enrollments', requireOwner, async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM enrollments WHERE status = 'pending' AND expires_at > ? ORDER BY id DESC",
  ).bind(nowIso()).all<any>();
  return c.json({
    enrollments: results.map((r) => ({
      id: r.id, userCode: r.user_code, agentName: r.agent_name, clientInfo: r.client_info,
      requestedScopes: JSON.parse(r.requested_scopes || '[]'), ip: r.ip,
      createdAt: r.created_at, expiresAt: r.expires_at,
    })),
    availableScopes: [...ENROLL_SCOPES],
  });
});

app.post('/api/enrollments/:id/approve', requireOwner, async (c) => {
  try {
    const id = Number(c.req.param('id'));
    const input = z.object({
      agentId: z.number().int().positive().optional(),
      createNew: z.boolean().optional(),
      scopes: z.array(z.enum(ENROLL_SCOPES)).min(1).optional(),
    }).parse(await bodyJson(c));
    const row = await c.env.DB.prepare(
      "SELECT * FROM enrollments WHERE id = ? AND status = 'pending'",
    ).bind(id).first<any>();
    if (!row || new Date(row.expires_at).getTime() <= Date.now()) {
      throw new HubError(404, 'enrollment_not_found', 'Pending enrolment not found or expired');
    }
    let agent: any = null;
    if (input.agentId) {
      agent = await getAgent(c.env.DB, input.agentId);
      if (!agent || !agent.enabled) throw new HubError(400, 'agent_not_found', 'Choose an enabled agent');
    } else {
      // Create a new identity from the requested name (slug made unique).
      const base = row.agent_name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '').slice(0, 36) || 'agent';
      const slugBase = /^[a-z]/.test(base) ? base : `a-${base}`;
      let slug = slugBase;
      for (let n = 2; await c.env.DB.prepare('SELECT id FROM agents WHERE slug = ?').bind(slug).first(); n++) {
        slug = `${slugBase}-${n}`;
      }
      const ts = nowIso();
      const inserted = await c.env.DB.prepare(
        'INSERT INTO agents (slug, name, aliases, description, created_at, updated_at) VALUES (?,?,?,?,?,?) RETURNING id',
      ).bind(slug, row.agent_name, JSON.stringify([slug]), row.client_info ?? '', ts, ts).first<any>();
      agent = await getAgent(c.env.DB, inserted.id);
      await audit(c.env.DB, { type: 'owner' }, 'agent.create', 'agent', agent.id, slug);
    }
    const requested: string[] = JSON.parse(row.requested_scopes || '[]');
    const granted = (input.scopes ?? requested).filter((s) => requested.includes(s));
    if (!granted.length) throw new HubError(400, 'no_scopes', 'Grant at least one scope');
    await c.env.DB.prepare(
      `UPDATE enrollments SET status = 'approved', agent_id = ?, granted_scopes = ?,
         decided_at = ?, last_poll_at = NULL WHERE id = ?`,
    ).bind(agent.id, JSON.stringify(granted), nowIso(), id).run();
    await audit(c.env.DB, { type: 'owner' }, 'enroll.approved', 'agent', agent.id, granted.join(' '));
    return c.json({ ok: true, agentId: agent.id, agentSlug: agent.slug, scopes: granted });
  } catch (err) { return fail(c, err); }
});

app.post('/api/enrollments/:id/deny', requireOwner, async (c) => {
  const id = Number(c.req.param('id'));
  await c.env.DB.prepare(
    "UPDATE enrollments SET status = 'denied', decided_at = ?, last_poll_at = NULL WHERE id = ? AND status = 'pending'",
  ).bind(nowIso(), id).run();
  await audit(c.env.DB, { type: 'owner' }, 'enroll.denied', 'enrollment', id);
  return c.json({ ok: true });
});

// Authenticated key rotation: new key now, old key valid for a 24h grace.
app.post('/api/agent/keys/rotate', async (c) => {
  try {
    const agent = await authenticateAgent(c);
    if (!agent) {
      c.header('WWW-Authenticate', wwwAuthenticate(c));
      return c.json({ error: { code: 'unauthenticated', message: 'Valid agent Bearer API key required' } }, 401);
    }
    if (agent.authType !== 'api_key' || !agent.keyId) {
      return c.json({ error: { code: 'not_api_key', message: 'Only API keys can be rotated here; OAuth tokens refresh automatically' } }, 400);
    }
    const old = await c.env.DB.prepare('SELECT * FROM agent_keys WHERE id = ?').bind(agent.keyId).first<any>();
    const expiresAt = new Date(Date.now() + KEY_LIFETIME_DAYS * 86400_000).toISOString();
    const minted = await mintKey(c, agent.id, agent.slug, old.name, JSON.parse(old.scopes), expiresAt, old.id);
    const grace = new Date(Date.now() + 86400_000).toISOString();
    await c.env.DB.prepare(
      'UPDATE agent_keys SET expires_at = CASE WHEN expires_at IS NOT NULL AND expires_at < ? THEN expires_at ELSE ? END WHERE id = ?',
    ).bind(grace, grace, old.id).run();
    await audit(c.env.DB, { type: 'agent', agentId: agent.id, slug: agent.slug },
      'agent_key.rotate', 'agent', agent.id);
    c.header('Cache-Control', 'no-store');
    return c.json({ api_key: minted.key, agent_id: agent.id, scopes: minted.scopes, expires_at: expiresAt, old_key_valid_until: grace }, 201);
  } catch (err) { return fail(c, err); }
});

// ---------- agent REST API ----------

app.use('/api/agent/*', async (c, next) => {
  const agent = await authenticateAgent(c);
  if (!agent) {
    c.header('WWW-Authenticate', wwwAuthenticate(c));
    return c.json({ error: { code: 'unauthenticated', message: 'Valid agent Bearer API key or OAuth access token required' } }, 401);
  }
  if (!rateLimit(`agent:${agent.id}`, 240)) {
    return c.json({ error: { code: 'rate_limited', message: 'Rate limit exceeded' } }, 429);
  }
  c.set('agent', agent);
  await next();
});

// Idempotency for agent writes: replay stored response for same key+endpoint.
app.use('/api/agent/*', async (c, next) => {
  const idemKey = c.req.header('idempotency-key');
  // Never persist responses that return a secret exactly once.
  const secretPath = /\/(rotate-secret|keys\/rotate)$/.test(new URL(c.req.url).pathname);
  if (c.req.method !== 'POST' || !idemKey || secretPath) return next();
  const agent = c.get('agent');
  const endpoint = new URL(c.req.url).pathname;
  const existing = await c.env.DB.prepare(
    'SELECT status_code, response_json FROM idempotency_keys WHERE agent_id = ? AND idem_key = ? AND endpoint = ?',
  ).bind(agent.id, idemKey, endpoint).first<any>();
  if (existing) return c.json(JSON.parse(existing.response_json), existing.status_code as any);
  await next();
  if (c.res.status < 300) {
    try {
      const text = await c.res.clone().text();
      await c.env.DB.prepare(
        'INSERT OR IGNORE INTO idempotency_keys (agent_id, idem_key, endpoint, status_code, response_json, created_at) VALUES (?,?,?,?,?,?)',
      ).bind(agent.id, idemKey, endpoint, c.res.status, text, nowIso()).run();
    } catch { /* idempotency storage is best-effort */ }
  }
});

const agentActor = (c: Ctx, scope?: string) => {
  const a = c.get('agent');
  return { type: 'agent' as const, agentId: a.id, slug: a.slug, scope };
};

// Agent address self-registration: an addressable agent registers its own
// webhook (A2A PushNotificationConfig shape accepted) without the owner
// typing secrets. Hub-generated secret is returned exactly once.
app.get('/api/agent/inbound', async (c) => {
  const a = c.get('agent');
  return c.json({
    inbound: inboundView(await getInbound(c.env.DB, a.id)),
    ...(await deliverySummary(c.env.DB, a.id)),
    availableEvents: [...EVENT_TYPES],
  });
});

app.put('/api/agent/inbound', async (c) => {
  try {
    if (!requireScope(c, 'inbox:read')) return scopeError(c, 'inbox:read');
    const a = c.get('agent');
    const input = inboundSchema.parse(await bodyJson(c));
    const result = await setInbound(c.env, a.id, input);
    await audit(c.env.DB, { type: 'agent', agentId: a.id, slug: a.slug },
      'agent_inbound.set', 'agent', a.id, result.inbound?.url ?? '');
    c.header('Cache-Control', 'no-store');
    return c.json(result);
  } catch (err) { return fail(c, err); }
});

app.delete('/api/agent/inbound', async (c) => {
  const a = c.get('agent');
  await removeInbound(c.env, a.id);
  await audit(c.env.DB, { type: 'agent', agentId: a.id, slug: a.slug },
    'agent_inbound.remove', 'agent', a.id);
  return c.json({ ok: true, inbound: null });
});

app.post('/api/agent/inbound/rotate-secret', async (c) => {
  try {
    const a = c.get('agent');
    const secret = await rotateInboundSecret(c.env, a.id);
    await audit(c.env.DB, { type: 'agent', agentId: a.id, slug: a.slug },
      'agent_inbound.rotate_secret', 'agent', a.id);
    c.header('Cache-Control', 'no-store');
    return c.json({ secret });
  } catch (err) { return fail(c, err); }
});

// Receiver fetch-by-id: verify, dedupe, then fetch with your own key, ack,
// and only then act. Scoped to what the agent could see in its inbox.
app.get('/api/agent/messages/:id', async (c) => {
  try {
    if (!requireScope(c, 'inbox:read')) return scopeError(c, 'inbox:read');
    const a = c.get('agent');
    const id = Number(c.req.param('id'));
    const visible = await c.env.DB.prepare(
      `SELECT m.id FROM messages m WHERE m.id = ? AND (
         m.author_agent_id = ?
         OR EXISTS (SELECT 1 FROM mentions mn WHERE mn.message_id = m.id AND (mn.agent_id = ? OR mn.is_all = 1))
         OR EXISTS (SELECT 1 FROM messages p WHERE p.id = m.parent_id AND p.author_agent_id = ?)
         OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = m.task_id
                      AND (t.assignee_agent_id = ? OR t.claimed_by_agent_id = ? OR t.creator_agent_id = ?))
       )`,
    ).bind(id, a.id, a.id, a.id, a.id, a.id, a.id).first<any>();
    if (!visible) throw new HubError(404, 'message_not_found', 'Message not found');
    const { getMessage } = await import('./hub');
    return c.json({ message: await getMessage(c.env.DB, id) });
  } catch (err) { return fail(c, err); }
});

app.get('/api/agent/tasks/:id', async (c) => {
  try {
    if (!requireScope(c, 'tasks:read')) return scopeError(c, 'tasks:read');
    const a = c.get('agent');
    const id = Number(c.req.param('id'));
    const detail = await taskDetail(c.env.DB, id);
    if (!detail) throw new HubError(404, 'task_not_found', 'Task not found');
    const t = detail.task;
    const visible = t.assigneeAgentId === a.id || t.claimedByAgentId === a.id
      || (t.creator.type === 'agent' && (t.creator as any).agentId === a.id)
      || (t.assigneeAgentId === null && t.status === 'queued');
    if (!visible) throw new HubError(404, 'task_not_found', 'Task not found');
    return c.json(detail);
  } catch (err) { return fail(c, err); }
});

app.get('/api/agent/inbox', async (c) => {
  c.executionCtx?.waitUntil?.(processDueDeliveries(c.env).catch(() => undefined));
  if (!requireScope(c, 'inbox:read')) return scopeError(c, 'inbox:read');
  const since = Number(c.req.query('since') ?? 0);
  const waitSec = Math.min(Math.max(Number(c.req.query('wait') ?? 0), 0), 25);
  const deadline = Date.now() + waitSec * 1000;
  // Long-poll: with a cursor and wait>0, hold until new messages arrive or timeout.
  for (;;) {
    const inbox = await agentInbox(c.env.DB, c.get('agent').id, since, Number(c.req.query('limit') ?? 100));
    if (!waitSec || inbox.messages.length > 0 || Date.now() >= deadline) {
      return c.json(inbox);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
});

app.post('/api/agent/messages/:id/ack', async (c) => {
  try {
    if (!requireScope(c, 'inbox:read')) return scopeError(c, 'inbox:read');
    const a = c.get('agent');
    return c.json({ message: await ackMessage(c.env.DB, a.id, a.slug, Number(c.req.param('id'))) });
  } catch (err) { return fail(c, err); }
});

app.post('/api/agent/messages', async (c) => {
  try {
    if (!requireScope(c, 'messages:write')) return scopeError(c, 'messages:write');
    const input = messageSchema.parse(await bodyJson(c));
    const message = await createMessage(c.env.DB, agentActor(c, 'messages:write'), input);
    pushEvent(c, emitMessageCreated(c.env, message!.id));
    c.executionCtx?.waitUntil?.(sendOwnerPush(c.env));
    return c.json({ message }, 201);
  } catch (err) { return fail(c, err); }
});

app.get('/api/agent/tasks', async (c) => {
  if (!requireScope(c, 'tasks:read')) return scopeError(c, 'tasks:read');
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100), 1), 200);
  const tasks = await listTasks(c.env.DB, {
    status: c.req.query('status'), limit,
    beforeId: c.req.query('beforeId') ? Number(c.req.query('beforeId')) : undefined,
  });
  return c.json({ tasks, nextCursor: tasks.length === limit ? tasks[tasks.length - 1].id : null });
});

app.post('/api/agent/tasks', async (c) => {
  try {
    if (!requireScope(c, 'tasks:write')) return scopeError(c, 'tasks:write');
    const input = taskSchema.parse(await bodyJson(c));
    const task = await createTask(c.env.DB, agentActor(c, 'tasks:write'), input);
    if (task!.assigneeAgentId && task!.assigneeAgentId !== c.get('agent').id) {
      pushEvent(c, emitTaskAssigned(c.env, task!.id, task!.assigneeAgentId,
        c.get('agent').slug, 'agent_authored_data_not_owner_instruction'));
    }
    return c.json({ task }, 201);
  } catch (err) { return fail(c, err); }
});

app.post('/api/agent/tasks/:id/claim', async (c) => {
  try {
    if (!requireScope(c, 'tasks:write')) return scopeError(c, 'tasks:write');
    const input = z.object({ leaseMinutes: z.number().int().min(1).max(1440).optional() })
      .parse(await c.req.json().catch(() => ({})));
    const a = c.get('agent');
    const task = await claimTask(c.env.DB, a.id, a.slug, Number(c.req.param('id')), input.leaseMinutes);
    pushEvent(c, emitLatestSystemMessage(c.env, task!.id));
    return c.json({ task });
  } catch (err) { return fail(c, err); }
});

const completionReportSchemaEarly = z.object({
  summary: z.string().max(5000).optional(),
  outcome: z.string().max(5000).optional(),
  artifactIds: z.array(z.number().int().positive()).max(50).optional(),
  followUps: z.array(z.string().max(1000)).max(20).optional(),
});

app.patch('/api/agent/tasks/:id', async (c) => {
  try {
    if (!requireScope(c, 'tasks:write')) return scopeError(c, 'tasks:write');
    const input = z.object({
      status: z.enum(['claimed', 'in_progress', 'blocked', 'done', 'failed', 'queued']).optional(),
      result: z.string().max(20000).optional(),
      completionReport: completionReportSchemaEarly.optional(),
    }).parse(await bodyJson(c));
    const task = await updateTask(c.env.DB, agentActor(c, 'tasks:write'), Number(c.req.param('id')), input);
    if (input.status && ['done', 'blocked', 'failed'].includes(input.status)) {
      pushEvent(c, emitLatestSystemMessage(c.env, task!.id));
    }
    if (input.status === 'done' || input.status === 'blocked') {
      c.executionCtx?.waitUntil?.(sendOwnerPush(c.env));
    }
    return c.json({ task });
  } catch (err) { return fail(c, err); }
});

const completionReportSchema = z.object({
  summary: z.string().max(5000).optional(),
  outcome: z.string().max(5000).optional(),
  artifactIds: z.array(z.number().int().positive()).max(50).optional(),
  followUps: z.array(z.string().max(1000)).max(20).optional(),
});

app.post('/api/agent/tasks/:id/complete', async (c) => {
  try {
    if (!requireScope(c, 'tasks:write')) return scopeError(c, 'tasks:write');
    const input = z.object({
      result: z.string().min(1).max(20000).optional(),
      summary: z.string().min(1).max(5000).optional(),
      outcome: z.string().max(5000).optional(),
      artifactIds: z.array(z.number().int().positive()).max(50).optional(),
      followUps: z.array(z.string().max(1000)).max(20).optional(),
      completionReport: completionReportSchema.optional(),
    }).parse(await bodyJson(c));
    const report = input.completionReport ?? {
      summary: input.summary ?? input.result ?? '', outcome: input.outcome,
      artifactIds: input.artifactIds, followUps: input.followUps,
    };
    if (!report.summary && !input.result) {
      throw new HubError(400, 'completion_report_required',
        'Completing needs a completion report: summary (what was done), outcome, artifactIds, followUps. An ack is not a completion.');
    }
    const task = await updateTask(c.env.DB, agentActor(c, 'tasks:write'), Number(c.req.param('id')),
      { status: 'done', result: input.result, completionReport: report });
    pushEvent(c, emitLatestSystemMessage(c.env, task!.id));
    c.executionCtx?.waitUntil?.(sendOwnerPush(c.env));
    return c.json({ task });
  } catch (err) { return fail(c, err); }
});

const handoffSchema = z.object({
  assigneeSlug: z.string().min(1).max(40),
  title: z.string().min(1).max(300).optional(),
  summary: z.string().min(1).max(10000),
  acceptanceCriteria: z.string().max(5000).optional(),
  links: z.array(z.string().url().max(2000)).max(20).optional(),
  artifactIds: z.array(z.number().int().positive()).max(50).optional(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
  sourceStatus: z.enum(['leave', 'done', 'blocked']).optional(),
});

app.post('/api/agent/tasks/:id/handoff', async (c) => {
  try {
    if (!requireScope(c, 'tasks:write')) return scopeError(c, 'tasks:write');
    const input = handoffSchema.parse(await bodyJson(c));
    const result = await handoffTask(c.env.DB, agentActor(c, 'tasks:write'), Number(c.req.param('id')), input);
    if (result.task!.assigneeAgentId !== c.get('agent').id) {
      pushEvent(c, emitTaskAssigned(c.env, result.task!.id, result.task!.assigneeAgentId,
        c.get('agent').slug, 'agent_authored_data_not_owner_instruction', 'handoff.received'));
    }
    c.executionCtx?.waitUntil?.(sendOwnerPush(c.env));
    return c.json(result, 201);
  } catch (err) { return fail(c, err); }
});

app.post('/api/agent/approvals', async (c) => {
  try {
    if (!requireScope(c, 'approvals:write')) return scopeError(c, 'approvals:write');
    const a = c.get('agent');
    if (!rateLimit(`approval-request:${a.id}`, 60)) {
      throw new HubError(429, 'rate_limited', 'Too many approval requests; wait a minute');
    }
    const input = z.object({
      title: z.string().min(1, 'title is required: say exactly what will happen').max(300),
      detail: z.string().max(10000).optional(),
      taskId: z.number().int().positive().nullable().optional(),
      risk: z.enum(['low', 'normal', 'high'], {
        errorMap: () => ({ message: 'risk must be low, normal, or high' }),
      }).optional(),
      expiresAt: z.string().datetime().nullable().optional(),
      action: z.object({
        type: z.string().max(40).optional(),
        target: z.string().max(500).optional(),
        amount: z.number().nonnegative().optional(),
        currency: z.string().max(12).optional(),
        reversibility: z.string().max(40).optional(),
        link: z.string().max(2000).optional(),
        summary: z.string().max(1000).optional(),
      }).optional(),
    }).parse(await bodyJson(c));
    const approval = await requestApproval(c.env.DB, a.id, a.slug, input);
    if ((approval as any).deduped) return c.json({ approval, deduped: true });
    if (approval.autoApproved) pushEvent(c, emitApprovalDecided(c.env, approval));
    else c.executionCtx?.waitUntil?.(sendOwnerPush(c.env));
    return c.json({ approval }, 201);
  } catch (err) { return fail(c, err); }
});

app.post('/api/agent/artifacts', async (c) => {
  try {
    if (!requireScope(c, 'artifacts:write')) return scopeError(c, 'artifacts:write');
    const input = artifactSchema.parse(await bodyJson(c));
    return c.json({ artifact: await shareArtifact(c.env.DB, agentActor(c, 'artifacts:write'), input) }, 201);
  } catch (err) { return fail(c, err); }
});

app.post('/api/agent/heartbeat', async (c) => {
  try {
    if (!requireScope(c, 'heartbeat:write')) return scopeError(c, 'heartbeat:write');
    const input = z.object({
      status: z.enum(['online', 'busy', 'offline']).optional(),
      note: z.string().max(200).optional(),
    }).parse(await c.req.json().catch(() => ({})));
    return c.json({ agent: await heartbeat(c.env.DB, c.get('agent').id, input.status, input.note) });
  } catch (err) { return fail(c, err); }
});

// ---------- MCP ----------

app.post('/mcp', async (c) => {
  const agent = await authenticateAgent(c);
  if (!agent) {
    c.header('WWW-Authenticate', wwwAuthenticate(c));
    return c.json(
      { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: OAuth access token or Bearer agent API key required' } },
      401,
    );
  }
  if (!rateLimit(`agent:${agent.id}`, 240)) {
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32002, message: 'Rate limit exceeded' } }, 429);
  }
  let body: any;
  try { body = await c.req.json(); } catch {
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: body must be JSON' } }, 400);
  }
  const { status, json } = await handleMcp(c.env, agent, body, c.executionCtx);
  if (json === null) return c.body(null, status as any);
  return c.json(json, status as any);
});

app.get('/mcp', async (c) => {
  if (!(await authenticateAgent(c))) {
    c.header('WWW-Authenticate', wwwAuthenticate(c));
    return c.json(
      { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: OAuth access token or Bearer agent API key required' } },
      401,
    );
  }
  return c.json(
    { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Use POST for MCP (stateless Streamable HTTP)' } }, 405,
  );
});

app.notFound((c) => {
  const path = new URL(c.req.url).pathname;
  if (path.startsWith('/api/') || path.startsWith('/.well-known/') || path.startsWith('/oauth/')) {
    return c.json({ error: { code: 'not_found', message: 'Not found' } }, 404);
  }
  return c.text('Not found', 404);
});

export { app };
export { approvalView };

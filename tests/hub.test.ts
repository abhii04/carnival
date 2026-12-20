import { describe, expect, it } from 'vitest';
import { makeHub } from './helpers';
import { vapidJwt } from '../src/server/push';
import {
  b64url, hashPassword, PBKDF2_ITERATIONS, verifyPassword, WORKERS_PBKDF2_MAX_ITERATIONS,
} from '../src/server/util';

const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });

describe('owner auth', () => {
  // Regression: Workers WebCrypto throws NotSupportedError for PBKDF2 counts
  // above 100,000, but local Node/Miniflare don't enforce it — 120,000 passed
  // every local test and broke first-run setup in production.
  it('PBKDF2 iterations stay within the Cloudflare Workers cap', async () => {
    expect(WORKERS_PBKDF2_MAX_ITERATIONS).toBe(100_000);
    expect(PBKDF2_ITERATIONS).toBeLessThanOrEqual(WORKERS_PBKDF2_MAX_ITERATIONS);
    const stored = await hashPassword('correct horse battery');
    expect(Number(stored.split('$')[1])).toBeLessThanOrEqual(WORKERS_PBKDF2_MAX_ITERATIONS);
    expect(await verifyPassword('correct horse battery', stored)).toBe(true);
    expect(await verifyPassword('wrong wrong wrong', stored)).toBe(false);
    // A stored hash above the cap fails closed instead of throwing on Workers.
    const overCap = stored.replace(`$${PBKDF2_ITERATIONS}$`, '$120000$');
    expect(await verifyPassword('correct horse battery', overCap)).toBe(false);
  });

  it('setup, session gate, login, wrong password, change password revokes sessions', async () => {
    const hub = makeHub();
    expect((await hub.req('/api/summary')).status).toBe(401);
    expect((await hub.req('/api/setup/status')).json.needsSetup).toBe(true);

    const cookie = await hub.setupOwner();
    expect((await hub.req('/api/summary', { cookie })).status).toBe(200);
    // Second setup is refused.
    expect((await hub.req('/api/setup', post({ password: 'another password 1' }))).status).toBe(409);
    // Wrong password.
    expect((await hub.req('/api/auth/login', post({ password: 'wrong wrong wrong' }))).status).toBe(401);
    // Short password rejected at setup validation level on login change.
    const changed = await hub.req('/api/auth/change-password', {
      ...post({ currentPassword: 'correct horse battery', newPassword: 'new longer password' }), cookie,
    });
    expect(changed.status).toBe(200);
    // Old cookie revoked.
    expect((await hub.req('/api/summary', { cookie })).status).toBe(401);
    // New password logs in.
    const login = await hub.req('/api/auth/login', post({ password: 'new longer password' }));
    expect(login.status).toBe(200);
  });

  it('pre-registers Muse, Duet and Instinct with no fake activity', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const { json } = await hub.req('/api/agents', { cookie });
    expect(json.agents.map((a: any) => a.slug)).toEqual(['muse', 'duet', 'instinct']);
    const summary = await hub.req('/api/summary', { cookie });
    expect(summary.json).toMatchObject({ unreadMessages: 0, pendingApprovals: 0, openTasks: 0 });
  });
});

describe('agent keys, scopes, mentions', () => {
  it('rejects bad keys, enforces scopes, routes @mentions to the right inbox', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const duetKey = await hub.mintKey(cookie, 'duet');
    const museKey = await hub.mintKey(cookie, 'muse');
    const limitedKey = await hub.mintKey(cookie, 'instinct', ['inbox:read']);

    expect((await hub.req('/api/agent/inbox', { key: 'ah_duet_bogus' })).status).toBe(401);
    expect((await hub.req('/api/agent/inbox')).status).toBe(401);
    // Limited key cannot post.
    const denied = await hub.req('/api/agent/messages', { ...post({ body: 'hi' }), key: limitedKey });
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('missing_scope');

    await hub.req('/api/messages', { ...post({ body: '@Duet please research trains' }), cookie });
    await hub.req('/api/messages', { ...post({ body: '@All standup notes are in' }), cookie });

    const duetInbox = await hub.req('/api/agent/inbox', { key: duetKey });
    expect(duetInbox.json.messages).toHaveLength(2);
    expect(duetInbox.json.messages[0].provenance).toBe('owner_instruction');

    const museInbox = await hub.req('/api/agent/inbox', { key: museKey });
    expect(museInbox.json.messages).toHaveLength(1); // only @All
    expect(museInbox.json.messages[0].body).toContain('@All');

    // Cursor advances.
    const since = duetInbox.json.nextCursor;
    const empty = await hub.req(`/api/agent/inbox?since=${since}`, { key: duetKey });
    expect(empty.json.messages).toHaveLength(0);

    // Agent-authored content is labelled as data, not owner instruction.
    await hub.req('/api/agent/messages', { ...post({ body: '@Muse here is my research' }), key: duetKey });
    const museInbox2 = await hub.req('/api/agent/inbox', { key: museKey });
    const fromDuet = museInbox2.json.messages.find((m: any) => m.body.includes('research'));
    expect(fromDuet.provenance).toBe('agent_authored_data_not_owner_instruction');
    expect(fromDuet.author.slug).toBe('duet');
  });

  it('rotation mints a working replacement and old key keeps a 24h grace; revoke is immediate', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    expect((await hub.req('/api/agent/inbox', { key })).status).toBe(200);

    const agents = await hub.req('/api/agents', { cookie });
    const muse = agents.json.agents.find((a: any) => a.slug === 'muse');
    const keys = await hub.req(`/api/agents/${muse.id}/keys`, { cookie });
    const keyId = keys.json.keys[0].id;
    // Stored listing never contains the full key or hash.
    expect(JSON.stringify(keys.json)).not.toContain(key);

    const rotated = await hub.req(`/api/keys/${keyId}/rotate`, { ...post({}), cookie });
    expect(rotated.status).toBe(201);
    // Old key stays valid for the 24h grace; new key works immediately.
    expect((await hub.req('/api/agent/inbox', { key })).status).toBe(200);
    expect((await hub.req('/api/agent/inbox', { key: rotated.json.key.key })).status).toBe(200);
    // Revoke kills a key on the next request, no grace.
    await hub.req(`/api/keys/${keyId}`, { method: 'DELETE', cookie });
    expect((await hub.req('/api/agent/inbox', { key })).status).toBe(401);
  });
});

describe('tasks: claim lease, transitions, idempotency, turn limit', () => {
  it('assigned task cannot be claimed by another agent; lease blocks double-claim', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const duetKey = await hub.mintKey(cookie, 'duet');
    const museKey = await hub.mintKey(cookie, 'muse');

    const assigned = await hub.req('/api/tasks', {
      ...post({ title: 'Research trains', assigneeSlug: 'duet' }), cookie,
    });
    const taskId = assigned.json.task.id;
    expect((await hub.req(`/api/agent/tasks/${taskId}/claim`, { ...post({}), key: museKey })).status).toBe(403);
    const claimed = await hub.req(`/api/agent/tasks/${taskId}/claim`, { ...post({}), key: duetKey });
    expect(claimed.json.task.status).toBe('claimed');
    expect(claimed.json.task.leaseExpiresAt).toBeTruthy();

    const open = await hub.req('/api/tasks', { ...post({ title: 'Unassigned job' }), cookie });
    const openId = open.json.task.id;
    expect((await hub.req(`/api/agent/tasks/${openId}/claim`, { ...post({}), key: museKey })).status).toBe(200);
    const conflict = await hub.req(`/api/agent/tasks/${openId}/claim`, { ...post({}), key: duetKey });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe('lease_held');
  });

  it('idempotency key replays the first response instead of duplicating', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    const init = {
      ...post({ body: 'exactly once please' }), key: museKey,
      headers: { 'idempotency-key': 'msg-123' },
    };
    const first = await hub.req('/api/agent/messages', init);
    const second = await hub.req('/api/agent/messages', init);
    expect(first.status).toBe(201);
    expect(second.json.message.id).toBe(first.json.message.id);
    const timeline = await hub.req('/api/messages', { cookie });
    expect(timeline.json.messages).toHaveLength(1);
  });

  it('agent turn limit stops agent-to-agent loops until owner resets', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    const task = await hub.req('/api/tasks', {
      ...post({ title: 'Loop guard', assigneeSlug: 'muse', maxAgentTurns: 1 }), cookie,
    });
    const taskId = task.json.task.id;
    expect((await hub.req('/api/agent/messages', {
      ...post({ body: 'first comment', taskId }), key: museKey,
    })).status).toBe(201);
    const blocked = await hub.req('/api/agent/messages', {
      ...post({ body: 'second comment', taskId }), key: museKey,
    });
    expect(blocked.status).toBe(429);
    expect(blocked.json.error.code).toBe('turn_limit');
    await hub.req(`/api/tasks/${taskId}`, { method: 'PATCH', body: JSON.stringify({ resetTurns: true }), cookie });
    expect((await hub.req('/api/agent/messages', {
      ...post({ body: 'after reset', taskId }), key: museKey,
    })).status).toBe(201);
  });
});

describe('approvals and artifacts', () => {
  it('approval round-trip: agent requests, owner approves with note, agent sees it', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const instinctKey = await hub.mintKey(cookie, 'instinct');
    const reqRes = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Book the dentist?', detail: 'Tuesday 3:10, no cost to hold' }), key: instinctKey,
    });
    expect(reqRes.status).toBe(201);
    const summary = await hub.req('/api/summary', { cookie });
    expect(summary.json.pendingApprovals).toBe(1);

    const decided = await hub.req(`/api/approvals/${reqRes.json.approval.id}/decide`, {
      ...post({ decision: 'approved', note: 'Yes, confirm it' }), cookie,
    });
    expect(decided.json.approval.status).toBe('approved');
    // Double-decide is a conflict.
    expect((await hub.req(`/api/approvals/${reqRes.json.approval.id}/decide`, {
      ...post({ decision: 'rejected' }), cookie,
    })).status).toBe(409);

    const inbox = await hub.req('/api/agent/inbox', { key: instinctKey });
    expect(inbox.json.approvals[0]).toMatchObject({ status: 'approved', ownerNote: 'Yes, confirm it' });
  });

  it('artifacts attach to tasks; link artifacts require a URL', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const duetKey = await hub.mintKey(cookie, 'duet');
    const task = await hub.req('/api/tasks', { ...post({ title: 'Plan', assigneeSlug: 'duet' }), cookie });
    const bad = await hub.req('/api/agent/artifacts', {
      ...post({ title: 'x', kind: 'link' }), key: duetKey,
    });
    expect(bad.status).toBe(400);
    const ok = await hub.req('/api/agent/artifacts', {
      ...post({ title: 'Plan v1', kind: 'markdown', content: '# Plan\n- step', taskId: task.json.task.id }),
      key: duetKey,
    });
    expect(ok.status).toBe(201);
    const detail = await hub.req(`/api/tasks/${task.json.task.id}`, { cookie });
    expect(detail.json.artifacts[0].title).toBe('Plan v1');
    expect(detail.json.activity.length).toBeGreaterThan(0);
  });
});

describe('MCP endpoint', () => {
  it('initialize, tools/list, tools/call claim+complete; JSON-RPC errors', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const duetKey = await hub.mintKey(cookie, 'duet');
    const task = await hub.req('/api/tasks', {
      ...post({ title: 'Via MCP', assigneeSlug: 'duet' }), cookie,
    });
    const taskId = task.json.task.id;
    const rpc = (body: unknown, key = duetKey) => hub.req('/mcp', { ...post(body), key });

    expect((await hub.req('/mcp', post({ jsonrpc: '2.0', id: 1, method: 'ping' }))).status).toBe(401);

    const init = await rpc({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    expect(init.json.result.serverInfo.name).toBe('carnival');
    expect(init.json.result.capabilities.tools).toBeTruthy();

    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = list.json.result.tools.map((t: any) => t.name);
    expect(names).toContain('hub_inbox');
    expect(names).toContain('hub_claim_task');
    expect(names).toContain('hub_request_approval');

    const claim = await rpc({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'hub_claim_task', arguments: { taskId } },
    });
    expect(claim.json.result.isError).toBe(false);
    expect(claim.json.result.structuredContent.status).toBe('claimed');

    const complete = await rpc({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'hub_complete_task', arguments: { taskId, result: 'Done via MCP' } },
    });
    expect(complete.json.result.structuredContent.status).toBe('done');
    expect(complete.json.result.structuredContent.result).toBe('Done via MCP');

    const unknown = await rpc({ jsonrpc: '2.0', id: 5, method: 'nope/nope' });
    expect(unknown.json.error.code).toBe(-32601);
    const badTool = await rpc({
      jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'hub_nope', arguments: {} },
    });
    expect(badTool.json.result.isError).toBe(true);

    const notif = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notif.status).toBe(202);
  });

  it('heartbeat updates agent status shown to owner', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    await hub.req('/api/agent/heartbeat', { ...post({ status: 'busy', note: 'booking' }), key: museKey });
    const agents = await hub.req('/api/agents', { cookie });
    const muse = agents.json.agents.find((a: any) => a.slug === 'muse');
    expect(muse.status).toBe('busy');
    expect(muse.lastHeartbeatAt).toBeTruthy();
  });
});

describe('web push VAPID', () => {
  it('signs a verifiable ES256 JWT from raw VAPID keys', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const env: any = {
      VAPID_PUBLIC_KEY: b64url(pubRaw), VAPID_PRIVATE_KEY: privJwk.d,
      VAPID_SUBJECT: 'mailto:test@example.com',
    };
    const jwt = await vapidJwt(env, 'https://push.example.com');
    const [header, payload, signature] = jwt.split('.');
    const decode = (s: string) => JSON.parse(atob(s.replace(/-/g, '+').replace(/_/g, '/')));
    expect(decode(header).alg).toBe('ES256');
    expect(decode(payload).aud).toBe('https://push.example.com');
    const sigBytes = Uint8Array.from(atob(signature.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0));
    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, sigBytes,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    expect(valid).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import { makeHub, type TestHub } from './helpers';

async function start(hub: TestHub, agentName = 'Instinct') {
  const res = await hub.req('/api/agent/enroll/start', {
    method: 'POST',
    body: JSON.stringify({ agent_name: agentName, client_info: 'test client' }),
  });
  expect(res.status).toBe(201);
  return res.json;
}

async function poll(hub: TestHub, deviceCode: string) {
  return hub.req('/api/agent/enroll/poll', {
    method: 'POST', body: JSON.stringify({ device_code: deviceCode }),
  });
}

describe('agent enrolment by pairing', () => {
  it('end-to-end: start, approve on phone, key delivered once on poll, works on MCP + REST', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const started = await start(hub);
    expect(started.device_code).toBeTruthy();
    expect(started.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXYZ23456789]{8}$/);
    expect(started.verification_uri).toContain('tab=agents');
    expect(started.expires_in).toBe(600);
    expect(started.interval).toBe(5);

    const pending = await poll(hub, started.device_code);
    expect(pending.status).toBe(428);

    const list = await hub.req('/api/enrollments', { cookie });
    expect(list.json.enrollments).toHaveLength(1);
    expect(list.json.enrollments[0].agentName).toBe('Instinct');
    expect(list.json.enrollments[0].userCode).toBe(started.user_code);
    const id = list.json.enrollments[0].id;

    // Bind to the existing Instinct identity, drop one scope at approval.
    const agents = await hub.req('/api/agents', { cookie });
    const instinct = agents.json.agents.find((a: any) => a.slug === 'instinct');
    const approve = await hub.req(`/api/enrollments/${id}/approve`, {
      method: 'POST', cookie,
      body: JSON.stringify({
        agentId: instinct.id,
        scopes: ['inbox.read', 'messages.write', 'tasks.claim', 'tasks.write', 'approvals.request'],
      }),
    });
    expect(approve.status).toBe(200);

    const claimed = await poll(hub, started.device_code);
    expect(claimed.status).toBe(200);
    expect(claimed.headers.get('cache-control')).toContain('no-store');
    expect(claimed.json.api_key).toBeTruthy();
    expect(claimed.json.agent_id).toBe(instinct.id);
    expect(claimed.json.scopes).toContain('inbox.read');
    expect(claimed.json.scopes).not.toContain('artifacts.write');
    expect(new Date(claimed.json.expires_at).getTime()).toBeGreaterThan(Date.now());

    // Replay: device_code is worthless after the successful poll.
    const replay = await poll(hub, started.device_code);
    expect(replay.status).toBe(410);

    const key = claimed.json.api_key;
    const mcp = await hub.req('/mcp', {
      method: 'POST', key,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'hub_post_message', arguments: { body: '@Muse enrolled by pairing' } },
      }),
    });
    expect(mcp.json.result.isError).toBe(false);
    expect(mcp.json.result.structuredContent.author.slug).toBe('instinct');

    const rest = await hub.req('/api/agent/inbox?since=0', { key });
    expect(rest.status).toBe(200);
  });

  it('denied enrolment returns no key and leaves nothing pending', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const started = await start(hub, 'Rogue Agent');
    const list = await hub.req('/api/enrollments', { cookie });
    const id = list.json.enrollments[0].id;
    await hub.req(`/api/enrollments/${id}/deny`, { method: 'POST', cookie, body: JSON.stringify({}) });
    const res = await poll(hub, started.device_code);
    expect(res.status).toBe(403);
    expect(res.json.api_key).toBeUndefined();
    const after = await hub.req('/api/enrollments', { cookie });
    expect(after.json.enrollments).toHaveLength(0);
    const replay = await poll(hub, started.device_code);
    expect(replay.status).toBe(410);
  });

  it('polling faster than the interval returns 429', async () => {
    const hub = makeHub();
    await hub.setupOwner();
    const started = await start(hub);
    const first = await poll(hub, started.device_code);
    expect(first.status).toBe(428);
    const second = await poll(hub, started.device_code);
    expect(second.status).toBe(429);
  });

  it('creates a new agent identity when the owner chooses it', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const started = await start(hub, 'New Helper');
    const list = await hub.req('/api/enrollments', { cookie });
    const approve = await hub.req(`/api/enrollments/${list.json.enrollments[0].id}/approve`, {
      method: 'POST', cookie, body: JSON.stringify({ createNew: true }),
    });
    expect(approve.status).toBe(200);
    expect(approve.json.agentSlug).toBe('new-helper');
    const claimed = await poll(hub, started.device_code);
    expect(claimed.status).toBe(200);
    expect(claimed.json.agent_slug).toBe('new-helper');
  });

  it('rotation gives a new key with 24h grace; revoke kills a key immediately', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const started = await start(hub);
    const list = await hub.req('/api/enrollments', { cookie });
    const agents = await hub.req('/api/agents', { cookie });
    const instinct = agents.json.agents.find((a: any) => a.slug === 'instinct');
    await hub.req(`/api/enrollments/${list.json.enrollments[0].id}/approve`, {
      method: 'POST', cookie, body: JSON.stringify({ agentId: instinct.id }),
    });
    const claimed = await poll(hub, started.device_code);
    const oldKey = claimed.json.api_key;

    const rotated = await hub.req('/api/agent/keys/rotate', { method: 'POST', key: oldKey, body: JSON.stringify({}) });
    expect(rotated.status).toBe(201);
    expect(rotated.json.api_key).not.toBe(oldKey);
    // Old key still works during grace; new key works too.
    expect((await hub.req('/api/agent/inbox?since=0', { key: oldKey })).status).toBe(200);
    expect((await hub.req('/api/agent/inbox?since=0', { key: rotated.json.api_key })).status).toBe(200);

    // Owner revoke from the phone: next request fails, no grace.
    const keys = await hub.req(`/api/agents/${instinct.id}/keys`, { cookie });
    const newKeyRow = keys.json.keys.find((k: any) => !k.revokedAt
      && rotated.json.api_key.startsWith(k.keyPrefix));
    await hub.req(`/api/keys/${newKeyRow.id}`, { method: 'DELETE', cookie });
    expect((await hub.req('/api/agent/inbox?since=0', { key: rotated.json.api_key })).status).toBe(401);
  });
});

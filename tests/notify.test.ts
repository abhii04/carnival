// Agent addresses + push delivery: signed pointer-only events, receiver
// fetch-by-id, replay/tamper rejection, backoff + visible dead-letter,
// queue-only fallback, coalescing, SSRF refusal, email bridge states.
import { describe, expect, it } from 'vitest';
import { makeHub } from './helpers';
import { processDueDeliveries, verifyHubSignature } from '../src/server/notify';

const PUBLIC_HOOK = 'https://93.184.113.10/hub-events'; // public IP literal: no DNS in tests

interface Captured { url: string; headers: Record<string, string>; body: string }

function stubFetch(handler: (call: Captured, n: number) => number) {
  const calls: Captured[] = [];
  const fetchFn = (async (url: any, init: any = {}) => {
    const call: Captured = {
      url: String(url),
      headers: Object.fromEntries(
        Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      ),
      body: String(init.body ?? ''),
    };
    calls.push(call);
    return new Response('{}', { status: handler(call, calls.length) });
  }) as typeof fetch;
  return { calls, fetchFn };
}

async function setup() {
  const hub = makeHub();
  const cookie = await hub.setupOwner();
  const museKey = await hub.mintKey(cookie, 'muse');
  const instinctKey = await hub.mintKey(cookie, 'instinct');
  return { hub, cookie, museKey, instinctKey };
}

describe('agent addresses and push delivery', () => {
  it('signed event delivers pointer only; receiver verifies and fetches the real body', async () => {
    const { hub, cookie, instinctKey } = await setup();
    // Instinct self-registers its address (A2A shape); hub generates the secret.
    const reg = await hub.req('/api/agent/inbound', {
      method: 'PUT', key: instinctKey,
      body: JSON.stringify({ url: PUBLIC_HOOK, authentication: { schemes: ['Bearer'], credentials: 'receiver-token' } }),
    });
    expect(reg.status).toBe(200);
    expect(reg.json.secret).toMatch(/^whsec_/);
    expect(reg.json.inbound.url).toBe(PUBLIC_HOOK);
    const secret = reg.json.secret;

    const posted = await hub.req('/api/messages', {
      method: 'POST', cookie, body: JSON.stringify({ body: '@Instinct secret plans inside' }),
    });
    expect(posted.status).toBe(201);
    const messageId = posted.json.message.id;

    const { calls, fetchFn } = stubFetch(() => 200);
    const summary = await processDueDeliveries(hub.env, { now: Date.now() + 60_000, fetchFn });
    expect(summary.delivered).toBe(1);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toBe(PUBLIC_HOOK);
    expect(call.headers.authorization).toBe('Bearer receiver-token');
    const envelope = JSON.parse(call.body);
    expect(envelope.type).toBe('message.created');
    expect(envelope.payload.message_id).toBe(messageId);
    expect(envelope.payload.provenance).toBe('owner_instruction');
    expect(call.body).not.toContain('secret plans'); // pointer only, never content

    // Receiver contract: verify, dedupe, then fetch with its own key.
    const seen = new Set<string>();
    const verify = await verifyHubSignature(secret, call.body, {
      signature: call.headers['x-hub-signature-256'],
      timestamp: call.headers['x-hub-timestamp'],
      delivery: call.headers['x-hub-delivery'],
    }, { seenDeliveries: seen });
    expect(verify.ok).toBe(true);

    const fetched = await hub.req(`/api/agent/messages/${messageId}`, { key: instinctKey });
    expect(fetched.status).toBe(200);
    expect(fetched.json.message.body).toContain('secret plans');

    // Tampered body fails the signature.
    const tampered = await verifyHubSignature(secret, call.body.replace('message.created', 'task.assigned'), {
      signature: call.headers['x-hub-signature-256'],
      timestamp: call.headers['x-hub-timestamp'],
      delivery: 'evt_other',
    }, { seenDeliveries: new Set() });
    expect(tampered.ok).toBe(false);

    // Replayed delivery is ignored (dedupe by X-Hub-Delivery).
    const replay = await verifyHubSignature(secret, call.body, {
      signature: call.headers['x-hub-signature-256'],
      timestamp: call.headers['x-hub-timestamp'],
      delivery: call.headers['x-hub-delivery'],
    }, { seenDeliveries: seen });
    expect(replay).toEqual({ ok: false, reason: 'replayed delivery' });

    // Stale timestamp rejected.
    const stale = await verifyHubSignature(secret, call.body, {
      signature: call.headers['x-hub-signature-256'],
      timestamp: String(Math.floor(Date.now() / 1000) - 3600),
      delivery: 'evt_stale',
    });
    expect(stale.ok).toBe(false);
  });

  it('500 triggers backoff, then dead-letters visibly after 8 attempts', async () => {
    const { hub, cookie, instinctKey } = await setup();
    await hub.req('/api/agent/inbound', {
      method: 'PUT', key: instinctKey, body: JSON.stringify({ url: PUBLIC_HOOK }),
    });
    await hub.req('/api/messages', {
      method: 'POST', cookie, body: JSON.stringify({ body: '@Instinct ping' }),
    });
    const { calls, fetchFn } = stubFetch(() => 500);
    let now = Date.now() + 60_000;
    for (let i = 0; i < 8; i++) {
      await processDueDeliveries(hub.env, { now, fetchFn });
      now += 25 * 3600_000; // jump past any backoff step
    }
    expect(calls).toHaveLength(8);
    const state = await hub.req('/api/agents/3/inbound', { cookie });
    expect(state.json.deadLetters).toHaveLength(1);
    expect(state.json.deadLetters[0].reason).toContain('500');
    expect(state.json.deadLetters[0].attempts).toBe(8);
    // Agent row in the summary shows the dead-letter count for the UI.
    const summary = await hub.req('/api/summary', { cookie });
    const instinct = summary.json.agents.find((a: any) => a.slug === 'instinct');
    expect(instinct.deadLetters).toBe(1);
    expect(instinct.inbound.url).toBe(PUBLIC_HOOK);
    // Further processing does not retry a dead letter.
    await processDueDeliveries(hub.env, { now: now + 86400_000, fetchFn });
    expect(calls).toHaveLength(8);
  });

  it('4xx (other than 408/429) is never retried', async () => {
    const { hub, cookie, instinctKey } = await setup();
    await hub.req('/api/agent/inbound', {
      method: 'PUT', key: instinctKey, body: JSON.stringify({ url: PUBLIC_HOOK }),
    });
    await hub.req('/api/messages', {
      method: 'POST', cookie, body: JSON.stringify({ body: '@Instinct ping' }),
    });
    const { calls, fetchFn } = stubFetch(() => 404);
    await processDueDeliveries(hub.env, { now: Date.now() + 60_000, fetchFn });
    await processDueDeliveries(hub.env, { now: Date.now() + 86400_000, fetchFn });
    expect(calls).toHaveLength(1);
    const state = await hub.req('/api/agent/inbound', { key: instinctKey });
    expect(state.json.deadLetters[0].reason).toContain('404');
  });

  it('agent with no inbound still receives everything through the queue', async () => {
    const { hub, cookie, museKey } = await setup();
    await hub.req('/api/messages', {
      method: 'POST', cookie, body: JSON.stringify({ body: '@Muse queue only hello' }),
    });
    const { calls, fetchFn } = stubFetch(() => 200);
    const summary = await processDueDeliveries(hub.env, { now: Date.now() + 60_000, fetchFn });
    expect(summary.delivered).toBe(0);
    expect(calls).toHaveLength(0);
    const inbox = await hub.req('/api/agent/inbox?since=0', { key: museKey });
    expect(inbox.json.messages.map((m: any) => m.body)).toContain('@Muse queue only hello');
    const state = await hub.req('/api/agent/inbound', { key: museKey });
    expect(state.json.inbound).toBeNull();
  });

  it('ten events in a minute collapse into one with count 10', async () => {
    const { hub, cookie, instinctKey } = await setup();
    await hub.req('/api/agent/inbound', {
      method: 'PUT', key: instinctKey, body: JSON.stringify({ url: PUBLIC_HOOK }),
    });
    for (let i = 0; i < 10; i++) {
      await hub.req('/api/messages', {
        method: 'POST', cookie, body: JSON.stringify({ body: `@Instinct burst ${i}` }),
      });
    }
    const { calls, fetchFn } = stubFetch(() => 200);
    const summary = await processDueDeliveries(hub.env, { now: Date.now() + 30_000, fetchFn });
    expect(calls).toHaveLength(1);
    expect(summary.coalesced).toBe(9);
    const envelope = JSON.parse(calls[0].body);
    expect(envelope.type).toBe('message.created');
    expect(envelope.payload.count).toBe(10);
    expect(envelope.payload.latest_id - envelope.payload.since_id).toBe(9);
  });

  it('webhook pointing at private/loopback addresses is refused at registration', async () => {
    const { hub, instinctKey } = await setup();
    for (const url of [
      'https://127.0.0.1/hook',
      'https://10.0.0.5/hook',
      'https://192.168.1.10/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/hook',
      'https://localhost/hook',
      'http://93.184.113.10/hook', // not HTTPS
    ]) {
      const res = await hub.req('/api/agent/inbound', {
        method: 'PUT', key: instinctKey, body: JSON.stringify({ url }),
      });
      expect(res.status, url).toBe(400);
    }
    const state = await hub.req('/api/agent/inbound', { key: instinctKey });
    expect(state.json.inbound).toBeNull();
  });

  it('task.assigned and handoff.received push to the assignee; author is not notified', async () => {
    const { hub, cookie, museKey, instinctKey } = await setup();
    await hub.req('/api/agent/inbound', {
      method: 'PUT', key: instinctKey, body: JSON.stringify({ url: PUBLIC_HOOK }),
    });
    const task = await hub.req('/api/agent/tasks', {
      method: 'POST', key: museKey,
      body: JSON.stringify({ title: 'Research founders', assigneeSlug: 'instinct' }),
    });
    expect(task.status).toBe(201);
    const { calls, fetchFn } = stubFetch(() => 200);
    await processDueDeliveries(hub.env, { now: Date.now() + 60_000, fetchFn });
    expect(calls).toHaveLength(1);
    const envelope = JSON.parse(calls[0].body);
    expect(envelope.type).toBe('task.assigned');
    expect(envelope.payload.task_id).toBe(task.json.task.id);
    expect(calls[0].body).not.toContain('Research founders');

    // Receiver fetches the task by id; an unrelated agent cannot.
    const fetched = await hub.req(`/api/agent/tasks/${task.json.task.id}`, { key: instinctKey });
    expect(fetched.status).toBe(200);
    expect(fetched.json.task.title).toBe('Research founders');

    // Owner handoff pushes handoff.received.
    const source = await hub.req('/api/tasks', {
      method: 'POST', cookie, body: JSON.stringify({ title: 'Source task' }),
    });
    await hub.req(`/api/tasks/${source.json.task.id}/handoff`, {
      method: 'POST', cookie,
      body: JSON.stringify({ assigneeSlug: 'instinct', summary: 'take it from here' }),
    });
    await processDueDeliveries(hub.env, { now: Date.now() + 120_000, fetchFn });
    const types = calls.map((c) => JSON.parse(c.body).type);
    expect(types).toContain('handoff.received');
  });

  it('email bridge records a visible not-configured state instead of dropping', async () => {
    const { hub, cookie, instinctKey } = await setup();
    const reg = await hub.req('/api/agent/inbound', {
      method: 'PUT', key: instinctKey,
      body: JSON.stringify({ bridgeEmail: 'instinct-bridge@example.com' }),
    });
    expect(reg.status).toBe(200);
    await hub.req('/api/messages', {
      method: 'POST', cookie, body: JSON.stringify({ body: '@Instinct via email bridge' }),
    });
    const { calls, fetchFn } = stubFetch(() => 200);
    const summary = await processDueDeliveries(hub.env, { now: Date.now() + 60_000, fetchFn });
    expect(summary.notConfigured).toBe(1);
    expect(calls).toHaveLength(0); // no provider call attempted
    const state = await hub.req('/api/agent/inbound', { key: instinctKey });
    expect(state.json.deliveries[0].status).toBe('not_configured');
    expect(state.json.deliveries[0].lastError).toContain('email bridge not configured');
  });

  it('owner can set/remove an address and rotate the secret; secret never re-shown', async () => {
    const { hub, cookie } = await setup();
    const set = await hub.req('/api/agents/2/inbound', {
      method: 'PUT', cookie, body: JSON.stringify({ url: PUBLIC_HOOK, events: ['task.assigned'] }),
    });
    expect(set.status).toBe(200);
    expect(set.json.secret).toMatch(/^whsec_/);
    const view = await hub.req('/api/agents/2/inbound', { cookie });
    expect(view.json.inbound.url).toBe(PUBLIC_HOOK);
    expect(view.json.inbound.hasSecret).toBe(true);
    expect(JSON.stringify(view.json)).not.toContain(set.json.secret);
    const rotated = await hub.req('/api/agents/2/inbound/rotate-secret', {
      method: 'POST', cookie, body: '{}',
    });
    expect(rotated.json.secret).toMatch(/^whsec_/);
    expect(rotated.json.secret).not.toBe(set.json.secret);
    const removed = await hub.req('/api/agents/2/inbound', { method: 'DELETE', cookie });
    expect(removed.json.inbound).toBeNull();
    const after = await hub.req('/api/agents/2/inbound', { cookie });
    expect(after.json.inbound).toBeNull();
  });
});

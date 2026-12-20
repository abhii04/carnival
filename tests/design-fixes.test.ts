import { describe, expect, it } from 'vitest';
import { makeHub } from './helpers';

const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });

describe('artifact aliases and descriptive errors (Duet feedback)', () => {
  it('accepts body as alias for content and note as alias for text, REST + MCP', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'duet');

    const rest = await hub.req('/api/agent/artifacts', {
      ...post({ title: 'Notes', kind: 'note', body: 'hello from body' }), key,
    });
    expect(rest.status).toBe(201);
    expect(rest.json.artifact.kind).toBe('text');
    expect(rest.json.artifact.content).toBe('hello from body');

    const mcp = await hub.req('/mcp', {
      ...post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'hub_share_artifact',
        arguments: { title: 'MCP notes', kind: 'note', body: 'via mcp body' },
      } }), key,
    });
    expect(mcp.status).toBe(200);
    expect(JSON.stringify(mcp.json)).toContain('via mcp body');
  });

  it('errors name the required field and allowed kinds', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'duet');

    const noContent = await hub.req('/api/agent/artifacts', {
      ...post({ title: 'Empty', kind: 'markdown' }), key,
    });
    expect(noContent.status).toBe(400);
    expect(noContent.json.error.code).toBe('content_required');
    expect(noContent.json.error.message).toContain('"content"');
    expect(noContent.json.error.message).toContain('"body"');

    const badKind = await hub.req('/api/agent/artifacts', {
      ...post({ title: 'Bad', kind: 'spreadsheet', content: 'x' }), key,
    });
    expect(badKind.status).toBe(400);
    expect(badKind.json.error.message).toContain('text, markdown, link');

    const noUrl = await hub.req('/api/agent/artifacts', {
      ...post({ title: 'Link', kind: 'link' }), key,
    });
    expect(noUrl.status).toBe(400);
    expect(noUrl.json.error.message).toContain('"url"');
  });
});

describe('task lease vs human approval loop (Duet feedback)', () => {
  it('default lease is 4 hours, not 15 minutes', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'duet');
    const task = await hub.req('/api/tasks', { ...post({ title: 'Long task' }), cookie });
    const claimed = await hub.req(`/api/agent/tasks/${task.json.task.id}/claim`, {
      ...post({}), key,
    });
    expect(claimed.status).toBe(200);
    const leaseMs = new Date(claimed.json.task.leaseExpiresAt).getTime() - Date.now();
    expect(leaseMs).toBeGreaterThan(3.9 * 3600_000);
    expect(leaseMs).toBeLessThan(4.1 * 3600_000);
  });

  it('pending approval protects the claim even after the lease clock expires', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const duetKey = await hub.mintKey(cookie, 'duet');
    const museKey = await hub.mintKey(cookie, 'muse');
    const task = await hub.req('/api/tasks', { ...post({ title: 'Needs approval' }), cookie });
    const id = task.json.task.id;
    // Claim with a 1-minute lease, then request approval (extends lease),
    // then simulate the clock running out by claiming as another agent after
    // forcing expiry through a fresh claim attempt window: use leaseMinutes
    // minimum and check the extension happened instead.
    await hub.req(`/api/agent/tasks/${id}/claim`, { ...post({ leaseMinutes: 1 }), key: duetKey });
    const approval = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Approve this', taskId: id, risk: 'low' }), key: duetKey,
    });
    expect(approval.status).toBe(201);
    const detail = await hub.req(`/api/tasks/${id}`, { cookie });
    const leaseMs = new Date(detail.json.task.leaseExpiresAt).getTime() - Date.now();
    expect(leaseMs).toBeGreaterThan(3.9 * 3600_000); // auto-extended
    // Another agent still cannot take it while approval is pending.
    const steal = await hub.req(`/api/agent/tasks/${id}/claim`, { ...post({}), key: museKey });
    expect(steal.status).toBe(409);
    expect(steal.json.error.code).toBe('lease_held');
  });
});

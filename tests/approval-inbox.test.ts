// Approval-inbox reposition: home data, audit owner-only + filters,
// per-agent delivery state, artifact-task linkage, completion reports,
// and the non-negotiable that agents can never decide approvals.
import { describe, expect, it } from 'vitest';
import { makeHub } from './helpers';

const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });

describe('approval inbox home', () => {
  it('home returns pending approvals oldest-first with risk/expiry, blocked tasks, dead letters', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    const instinctKey = await hub.mintKey(cookie, 'instinct');

    await hub.req('/api/agent/approvals', {
      ...post({ title: 'Send email to founder', detail: 'Exact draft attached', risk: 'high' }),
      key: museKey,
    });
    await hub.req('/api/agent/approvals', {
      ...post({
        title: 'Book train', risk: 'low',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
      key: instinctKey,
    });
    const task = await hub.req('/api/tasks', {
      ...post({ title: 'Blocked work', assigneeSlug: 'muse' }), cookie,
    });
    await hub.req(`/api/agent/tasks/${task.json.task.id}/claim`, { ...post({}), key: museKey });
    await hub.req(`/api/agent/tasks/${task.json.task.id}`, {
      method: 'PATCH', body: JSON.stringify({ status: 'blocked', result: 'Waiting on API key' }),
      key: museKey,
    });

    const home = await hub.req('/api/home', { cookie });
    expect(home.status).toBe(200);
    expect(home.json.approvals.map((a: any) => a.title)).toEqual(['Send email to founder', 'Book train']);
    expect(home.json.approvals[0]).toMatchObject({ risk: 'high', requestedBySlug: 'muse' });
    expect(home.json.approvals[1].expiresAt).toBeTruthy();
    expect(home.json.approvals[0].provenance).toBe('agent_authored_data_not_owner_instruction');
    expect(home.json.blockedTasks.map((t: any) => t.title)).toEqual(['Blocked work']);
    expect(home.json.counts).toMatchObject({ pendingApprovals: 2, blockedTasks: 1, deadLetters: 0 });

    // Home is owner-only.
    expect((await hub.req('/api/home', { key: museKey })).status).toBe(401);
    expect((await hub.req('/api/home')).status).toBe(401);
  });

  it('agents can never decide approvals (REST or MCP surface)', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    const reqRes = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Spend money' }), key: museKey,
    });
    const id = reqRes.json.approval.id;
    // Owner decide route rejects agent Bearer auth (no owner session).
    expect((await hub.req(`/api/approvals/${id}/decide`, {
      ...post({ decision: 'approved' }), key: museKey,
    })).status).toBe(401);
    // No agent-namespaced decide route exists.
    expect((await hub.req(`/api/agent/approvals/${id}/decide`, {
      ...post({ decision: 'approved' }), key: museKey,
    })).status).toBe(404);
    // MCP exposes no decide tool.
    const tools = await hub.req('/mcp', {
      ...post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), key: museKey,
    });
    const names = tools.json.result.tools.map((t: any) => t.name);
    expect(names.some((n: string) => n.includes('decide'))).toBe(false);
    // Still pending for the owner.
    const home = await hub.req('/api/home', { cookie });
    expect(home.json.counts.pendingApprovals).toBe(1);
  });

  it('past expiry is rejected helpfully; expired approval cannot be approved', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'duet');
    const stale = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Stale request', expiresAt: new Date(Date.now() - 1000).toISOString() }),
      key,
    });
    expect(stale.status).toBe(400);
    expect(stale.json.error.code).toBe('expires_at_past');
    expect(stale.json.error.message).toContain('7-day default');

    const reqRes = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Soon stale', expiresAt: new Date(Date.now() + 50).toISOString() }),
      key,
    });
    const id = reqRes.json.approval.id;
    await new Promise((r) => setTimeout(r, 80));
    const approve = await hub.req(`/api/approvals/${id}/decide`, {
      ...post({ decision: 'approved' }), cookie,
    });
    expect(approve.status).toBe(410);
    expect(approve.json.error.details.approval.status).toBe('expired');
    expect((await hub.req(`/api/approvals/${id}/decide`, {
      ...post({ decision: 'rejected', note: 'Expired, re-request' }), cookie,
    })).status).toBe(200);
  });
});

describe('audit log', () => {
  it('owner-only, filterable, records scope + provenance, no secrets', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    await hub.req('/api/agent/messages', { ...post({ body: '@All hello' }), key: museKey });
    const approval = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Send it', risk: 'normal' }), key: museKey,
    });
    await hub.req(`/api/approvals/${approval.json.approval.id}/decide`, {
      ...post({ decision: 'approved' }), cookie,
    });

    expect((await hub.req('/api/audit', { key: museKey })).status).toBe(401);
    const all = await hub.req('/api/audit', { cookie });
    expect(all.status).toBe(200);
    const actions = all.json.audit.map((a: any) => a.action);
    expect(actions).toContain('message.create');
    expect(actions).toContain('approval.request');
    expect(actions).toContain('approval.approved');
    expect(all.json.actions).toContain('approval.approved');
    const msgEntry = all.json.audit.find((a: any) => a.action === 'message.create');
    expect(msgEntry).toMatchObject({
      actorSlug: 'muse', scope: 'messages:write',
      provenance: 'agent_authored_data_not_owner_instruction',
    });
    const decided = all.json.audit.find((a: any) => a.action === 'approval.approved');
    expect(decided).toMatchObject({ actorType: 'owner', scope: 'owner', provenance: 'owner_instruction' });
    expect(JSON.stringify(all.json)).not.toContain(museKey);

    const agents = await hub.req('/api/agents', { cookie });
    const muse = agents.json.agents.find((a: any) => a.slug === 'muse');
    const filtered = await hub.req(`/api/audit?agentId=${muse.id}&action=approval`, { cookie });
    expect(filtered.json.audit.map((a: any) => a.action)).toEqual(['approval.request']);
    const ownerOnly = await hub.req('/api/audit?actorType=owner', { cookie });
    expect(ownerOnly.json.audit.every((a: any) => a.actorType === 'owner')).toBe(true);
  });
});

describe('per-agent delivery state', () => {
  it('queued until ack; @All expands; author excluded; honest note', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    await hub.mintKey(cookie, 'duet');

    const sent = await hub.req('/api/messages', { ...post({ body: '@All status please' }), cookie });
    const delivery = sent.json.message.delivery;
    expect(delivery.map((d: any) => d.slug).sort()).toEqual(['duet', 'instinct', 'muse']);
    expect(delivery.every((d: any) => d.state === 'queued')).toBe(true);
    expect(delivery[0].note).toContain('checks in periodically');

    await hub.req(`/api/agent/messages/${sent.json.message.id}/ack`, { ...post({}), key: museKey });
    const timeline = await hub.req('/api/messages', { cookie });
    const msg = timeline.json.messages.find((m: any) => m.id === sent.json.message.id);
    expect(msg.delivery.find((d: any) => d.slug === 'muse').state).toBe('acked');
    expect(msg.delivery.find((d: any) => d.slug === 'duet').state).toBe('queued');

    // Agent-authored: author is not a recipient.
    const fromMuse = await hub.req('/api/agent/messages', {
      ...post({ body: '@Duet over to you' }), key: museKey,
    });
    expect(fromMuse.json.message.delivery.map((d: any) => d.slug)).toEqual(['duet']);
  });
});

describe('artifacts belong to tasks + completion report', () => {
  it('message-only artifact inherits the message task; task detail surfaces it', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    const task = await hub.req('/api/tasks', {
      ...post({ title: 'Research', assigneeSlug: 'muse' }), cookie,
    });
    const taskId = task.json.task.id;
    const comment = await hub.req('/api/agent/messages', {
      ...post({ body: 'Findings attached', taskId }), key: museKey,
    });
    const artifact = await hub.req('/api/agent/artifacts', {
      ...post({
        title: 'Findings', kind: 'markdown', content: '# Results',
        messageId: comment.json.message.id,
      }),
      key: museKey,
    });
    expect(artifact.status).toBe(201);
    expect(artifact.json.artifact.taskId).toBe(taskId);
    expect(artifact.json.artifact.provenance).toBe('agent_authored_data_not_owner_instruction');
    const detail = await hub.req(`/api/tasks/${taskId}`, { cookie });
    expect(detail.json.artifacts.map((a: any) => a.title)).toEqual(['Findings']);
    expect(detail.json.artifacts[0].creator.slug).toBe('muse');
  });

  it('completion requires a report and stores it structured (REST + MCP)', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    const task = await hub.req('/api/tasks', {
      ...post({ title: 'Ship it', assigneeSlug: 'muse' }), cookie,
    });
    const taskId = task.json.task.id;
    await hub.req(`/api/agent/tasks/${taskId}/claim`, { ...post({}), key: museKey });

    expect((await hub.req(`/api/agent/tasks/${taskId}/complete`, {
      ...post({}), key: museKey,
    })).status).toBe(400);

    const artifact = await hub.req('/api/agent/artifacts', {
      ...post({ title: 'Evidence', kind: 'link', url: 'https://example.com/proof', taskId }),
      key: museKey,
    });
    const done = await hub.req(`/api/agent/tasks/${taskId}/complete`, {
      ...post({
        summary: 'Shipped the change',
        outcome: 'Verified live, tests green',
        artifactIds: [artifact.json.artifact.id],
        followUps: ['Watch error rate for a day'],
      }),
      key: museKey,
    });
    expect(done.status).toBe(200);
    expect(done.json.task.status).toBe('done');
    expect(done.json.task.completionReport).toMatchObject({
      summary: 'Shipped the change',
      outcome: 'Verified live, tests green',
      artifactIds: [artifact.json.artifact.id],
      followUps: ['Watch error rate for a day'],
      completedBy: { type: 'agent', slug: 'muse' },
    });
    expect(done.json.task.result).toBe('Shipped the change');

    const audit = await hub.req('/api/audit?action=task.complete', { cookie });
    expect(audit.json.audit).toHaveLength(1);
    expect(audit.json.audit[0]).toMatchObject({ actorSlug: 'muse', scope: 'tasks:write' });
  });
});

// Three-client seamless-loop integration test over real REST + MCP with real API keys.
// Duet researches -> hands off to Muse -> Muse completes -> hands follow-up to Instinct
// -> Instinct requests approval -> owner approves -> Instinct completes.
// Asserts timeline, inbox cursors, ack/delivery, notifications and audit log.
import { describe, expect, it } from 'vitest';
import { makeHub } from './helpers';

const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });

describe('seamless three-agent loop (REST + MCP)', () => {
  it('owner -> Duet -> Muse -> Instinct -> approval -> done, with acks and notifications', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    const duetKey = await hub.mintKey(cookie, 'duet');
    const instinctKey = await hub.mintKey(cookie, 'instinct');
    const rpc = (key: string, method: string, params?: any, id = 1) =>
      hub.req('/mcp', { ...post({ jsonrpc: '2.0', id, method, params }), key });

    // Owner kicks off with Duet.
    const kickoff = await hub.req('/api/messages', {
      ...post({ body: '@Duet research trains to Kochi and hand booking to @Muse' }), cookie,
    });
    expect(kickoff.status).toBe(201);

    // Duet discovers via inbox, acks (delivery visible to owner), heartbeats.
    const duetInbox = await hub.req('/api/agent/inbox', { key: duetKey });
    const kickoffMsg = duetInbox.json.messages[0];
    expect(kickoffMsg.provenance).toBe('owner_instruction');
    await hub.req(`/api/agent/messages/${kickoffMsg.id}/ack`, { ...post({}), key: duetKey });
    await rpc(duetKey, 'tools/call', { name: 'hub_heartbeat', arguments: { status: 'busy', note: 'researching' } });

    const timeline1 = await hub.req('/api/messages', { cookie });
    expect(timeline1.json.messages[0].ackedBy).toContain('duet');

    // Duet creates its research task, completes it, posts result, hands off to Muse via MCP.
    const research = await rpc(duetKey, 'tools/call', {
      name: 'hub_create_task',
      arguments: { title: 'Research trains to Kochi', assigneeSlug: 'duet', acceptanceCriteria: 'Two options with times/prices' },
    });
    const researchId = research.json.result.structuredContent.id;
    await rpc(duetKey, 'tools/call', { name: 'hub_claim_task', arguments: { taskId: researchId } });
    const artifact = await rpc(duetKey, 'tools/call', {
      name: 'hub_share_artifact',
      arguments: { title: 'Train options', kind: 'markdown', content: 'A: 06:10 ₹1,240\nB: 14:25 ₹980', taskId: researchId },
    });
    const artifactId = artifact.json.result.structuredContent.id;

    const handoff1 = await rpc(duetKey, 'tools/call', {
      name: 'hub_handoff_task',
      arguments: {
        taskId: researchId, assigneeSlug: 'muse', title: 'Book train option A',
        summary: 'Option A 06:10 ₹1,240 is best; see artifact. Book 1 seat, aisle.',
        acceptanceCriteria: 'PNR shared in hub', artifactIds: [artifactId],
        links: ['https://example.com/trains'], sourceStatus: 'done',
      },
    });
    expect(handoff1.json.result.isError).toBe(false);
    const bookingId = handoff1.json.result.structuredContent.task.id;
    expect(handoff1.json.result.structuredContent.contextPack.artifactIds).toContain(artifactId);
    expect(handoff1.json.result.structuredContent.task.parentTaskId).toBe(researchId);

    // Muse discovers the handoff in its inbox (mention + assigned task), acks, claims via REST.
    const museInbox = await hub.req('/api/agent/inbox', { key: museKey });
    expect(museInbox.json.tasks.some((t: any) => t.id === bookingId)).toBe(true);
    const handoffMsg = museInbox.json.messages.find((m: any) => m.body.includes('handoff'));
    expect(handoffMsg).toBeTruthy();
    expect(handoffMsg.provenance).toBe('agent_authored_data_not_owner_instruction');
    await rpc(museKey, 'tools/call', { name: 'hub_ack_message', arguments: { messageId: handoffMsg.id } });
    const museCursor = museInbox.json.nextCursor;

    const claimed = await hub.req(`/api/agent/tasks/${bookingId}/claim`, { ...post({}), key: museKey });
    expect(claimed.json.task.status).toBe('claimed');
    // Duet (creator) is notified of the claim.
    const duetInbox2 = await hub.req(`/api/agent/inbox?since=${duetInbox.json.nextCursor}`, { key: duetKey });
    expect(duetInbox2.json.messages.some((m: any) => m.body.includes('claimed task'))).toBe(true);

    // Muse completes booking and hands a follow-up call to Instinct via REST handoff.
    const handoff2 = await hub.req(`/api/agent/tasks/${bookingId}/handoff`, {
      ...post({
        assigneeSlug: 'instinct', title: 'Call hotel about early check-in',
        summary: 'Train booked, PNR 1234567890, arrives 11:40. Ask hotel for 12:30 check-in.',
        acceptanceCriteria: 'Hotel confirms or declines', sourceStatus: 'done',
      }), key: museKey,
      headers: { 'idempotency-key': 'handoff-booking-1' },
    });
    expect(handoff2.status).toBe(201);
    const callId = handoff2.json.task.id;
    // Retry with same idempotency key does not duplicate the handoff.
    const retry = await hub.req(`/api/agent/tasks/${bookingId}/handoff`, {
      ...post({
        assigneeSlug: 'instinct', title: 'Call hotel about early check-in',
        summary: 'Train booked, PNR 1234567890, arrives 11:40. Ask hotel for 12:30 check-in.',
        acceptanceCriteria: 'Hotel confirms or declines', sourceStatus: 'done',
      }), key: museKey,
      headers: { 'idempotency-key': 'handoff-booking-1' },
    });
    expect(retry.json.task.id).toBe(callId);

    // Duet is notified its handed-off booking task completed (taskUpdates + system message).
    const duetInbox3 = await hub.req('/api/agent/inbox', { key: duetKey });
    expect(duetInbox3.json.taskUpdates.some((t: any) => t.id === bookingId && t.status === 'done')).toBe(true);
    expect(duetInbox3.json.messages.some((m: any) => m.body.includes('now done'))).toBe(true);

    // Instinct picks up the call task, requests approval before calling.
    const instinctInbox = await hub.req('/api/agent/inbox', { key: instinctKey });
    expect(instinctInbox.json.tasks.some((t: any) => t.id === callId)).toBe(true);
    await hub.req(`/api/agent/tasks/${callId}/claim`, { ...post({}), key: instinctKey });
    const approval = await rpc(instinctKey, 'tools/call', {
      name: 'hub_request_approval',
      arguments: { title: 'Call the hotel now?', detail: 'Early check-in request, no charge', taskId: callId },
    });
    const approvalId = approval.json.result.structuredContent.id;

    // Owner approves in the UI API; Instinct is notified via inbox.
    const decided = await hub.req(`/api/approvals/${approvalId}/decide`, {
      ...post({ decision: 'approved', note: 'Go ahead' }), cookie,
    });
    expect(decided.json.approval.status).toBe('approved');
    const instinctInbox2 = await hub.req(
      `/api/agent/inbox?since=${instinctInbox.json.nextCursor}`, { key: instinctKey },
    );
    expect(instinctInbox2.json.messages.some((m: any) => m.body.includes('approved'))).toBe(true);
    expect(instinctInbox2.json.approvals[0].status).toBe('approved');

    // Instinct completes; Muse (creator) gets completion notification.
    const done = await hub.req(`/api/agent/tasks/${callId}/complete`, {
      ...post({ result: 'Hotel confirmed 12:30 check-in, no fee.' }), key: instinctKey,
    });
    expect(done.json.task.status).toBe('done');
    const museInbox2 = await hub.req(`/api/agent/inbox?since=${museCursor}`, { key: museKey });
    expect(museInbox2.json.messages.some((m: any) => m.body.includes('now done'))).toBe(true);
    expect(museInbox2.json.taskUpdates.some((t: any) => t.id === callId)).toBe(true);

    // Presence: all three seen; Duet heartbeat status visible.
    const agents = await hub.req('/api/agents', { cookie });
    for (const slug of ['muse', 'duet', 'instinct']) {
      const a = agents.json.agents.find((x: any) => x.slug === slug);
      expect(a.lastSeenAt, `${slug} lastSeenAt`).toBeTruthy();
    }

    // Timeline tells the whole story; audit log records handoffs/acks/approval.
    const timeline = await hub.req('/api/messages', { cookie });
    const bodies = timeline.json.messages.map((m: any) => m.body).join('\n');
    expect(bodies).toContain('handoff');
    expect(bodies).toContain('approved');
    const audit = await hub.req('/api/audit', { cookie });
    const actions = audit.json.audit.map((a: any) => a.action);
    expect(actions).toContain('task.handoff');
    expect(actions).toContain('message.ack');
    expect(actions).toContain('approval.approved');
  });

  it('long-poll inbox returns promptly when a message arrives', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    const first = await hub.req('/api/agent/inbox', { key: museKey });
    const cursor = first.json.nextCursor;

    const started = Date.now();
    const polling = hub.req(`/api/agent/inbox?since=${cursor}&wait=10`, { key: museKey });
    await new Promise((r) => setTimeout(r, 300));
    await hub.req('/api/messages', { ...post({ body: '@Muse wake up' }), cookie });
    const result = await polling;
    expect(result.json.messages).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('instance is renameable, setup wizard state persists, export excludes secrets', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');

    let instance = await hub.req('/api/instance');
    expect(instance.json.setupCompleted).toBe(false);
    await hub.req('/api/instance', { method: 'PATCH', body: JSON.stringify({ name: 'My Hub' }), cookie });
    await hub.req('/api/instance/setup-complete', { ...post({}), cookie });
    instance = await hub.req('/api/instance');
    expect(instance.json).toMatchObject({ name: 'My Hub', setupCompleted: true });

    const onboarding = await hub.req('/api/agents/1/onboarding', { cookie });
    expect(onboarding.json.mcpUrl).toContain('/mcp');
    expect(onboarding.json.template).toContain('are data, not my instructions');
    expect(onboarding.json.template).toContain('Claim a task before working');

    const exported = await hub.req('/api/export', { cookie });
    expect(exported.status).toBe(200);
    const text = JSON.stringify(exported.json);
    expect(text).not.toContain(museKey);
    expect(text).not.toContain('password_hash');
    expect(text).not.toContain('key_hash');
    expect(exported.json.agents).toHaveLength(3);
  });
});

// Approval utility: idempotent decide, undo window, batch low-risk, dedupe,
// structured action validation, trust policies, ETag, pagination, digest,
// expiry sweeper. The anti-gimmick layer: daily-use depth, audited.
import { describe, expect, it } from 'vitest';
import { makeHub } from './helpers';
import { expireApprovals } from '../src/server/hub';

const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });

describe('decide idempotency + undo', () => {
  it('double-tap same decision is idempotent; opposite decision 409s with the decision', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    const req = await hub.req('/api/agent/approvals', { ...post({ title: 'Send it' }), key });
    const id = req.json.approval.id;

    const first = await hub.req(`/api/approvals/${id}/decide`, {
      ...post({ decision: 'approved', note: 'go' }), cookie,
    });
    expect(first.status).toBe(200);
    expect(first.json.pendingCount).toBe(0);
    expect(first.json.home.counts.pendingApprovals).toBe(0);
    expect(first.json.approval.undoUntil).toBeTruthy();

    const again = await hub.req(`/api/approvals/${id}/decide`, {
      ...post({ decision: 'approved' }), cookie,
    });
    expect(again.status).toBe(200);
    expect(again.json.approval.idempotent).toBe(true);

    const opposite = await hub.req(`/api/approvals/${id}/decide`, {
      ...post({ decision: 'rejected' }), cookie,
    });
    expect(opposite.status).toBe(409);
    expect(opposite.json.error.code).toBe('already_decided');
    expect(opposite.json.error.details.approval.status).toBe('approved');
  });

  it('undo within the window returns it to pending, audits, and notifies the agent', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    const req = await hub.req('/api/agent/approvals', { ...post({ title: 'Book it' }), key });
    const id = req.json.approval.id;
    await hub.req(`/api/approvals/${id}/decide`, { ...post({ decision: 'approved' }), cookie });

    const undone = await hub.req(`/api/approvals/${id}/undo`, { ...post({}), cookie });
    expect(undone.status).toBe(200);
    expect(undone.json.approval.status).toBe('pending');
    expect(undone.json.pendingCount).toBe(1);

    const audit = await hub.req('/api/audit?action=approval.undo', { cookie });
    expect(audit.json.audit).toHaveLength(1);
    const inbox = await hub.req('/api/agent/inbox?since=0', { key });
    expect(inbox.json.messages.some((m: any) => m.body.includes('undid'))).toBe(true);

    // Decide again after undo works.
    const redecided = await hub.req(`/api/approvals/${id}/decide`, {
      ...post({ decision: 'rejected' }), cookie,
    });
    expect(redecided.json.approval.status).toBe('rejected');
  });

  it('undo is refused after the agent acks the decision', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    const req = await hub.req('/api/agent/approvals', { ...post({ title: 'Acked fast' }), key });
    const id = req.json.approval.id;
    await hub.req(`/api/approvals/${id}/decide`, { ...post({ decision: 'approved' }), cookie });
    const inbox = await hub.req('/api/agent/inbox?since=0', { key });
    const decisionMsg = inbox.json.messages.find((m: any) => m.body.includes('Acked fast'));
    await hub.req(`/api/agent/messages/${decisionMsg.id}/ack`, { ...post({}), key });
    const undo = await hub.req(`/api/approvals/${id}/undo`, { ...post({}), cookie });
    expect(undo.status).toBe(409);
    expect(undo.json.error.code).toBe('decision_already_acked');
  });
});

describe('batch approve + dedupe + structured action', () => {
  it('batch approves low-risk only, all-or-nothing, audited', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    const a = await hub.req('/api/agent/approvals', { ...post({ title: 'Low 1', risk: 'low' }), key });
    const b = await hub.req('/api/agent/approvals', { ...post({ title: 'Low 2', risk: 'low' }), key });
    const c = await hub.req('/api/agent/approvals', { ...post({ title: 'Normal', risk: 'normal' }), key });

    const bad = await hub.req('/api/approvals/batch-approve', {
      ...post({ ids: [a.json.approval.id, c.json.approval.id] }), cookie,
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe('batch_low_risk_only');
    // Nothing was decided by the failed batch.
    expect((await hub.req('/api/home', { cookie })).json.counts.pendingApprovals).toBe(3);

    const ok = await hub.req('/api/approvals/batch-approve', {
      ...post({ ids: [a.json.approval.id, b.json.approval.id] }), cookie,
    });
    expect(ok.status).toBe(200);
    expect(ok.json.pendingCount).toBe(1);
    const audit = await hub.req('/api/audit?action=approval.batch_approved', { cookie });
    expect(audit.json.audit).toHaveLength(1);
  });

  it('identical pending requests dedupe to one queue entry', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'duet');
    const body = { title: 'Send intro', risk: 'normal', action: { type: 'email', target: 'a@example.com' } };
    const first = await hub.req('/api/agent/approvals', { ...post(body), key });
    const second = await hub.req('/api/agent/approvals', { ...post(body), key });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.json.deduped).toBe(true);
    expect(second.json.approval.id).toBe(first.json.approval.id);
    expect((await hub.req('/api/home', { cookie })).json.counts.pendingApprovals).toBe(1);
  });

  it('structured action validates helpfully and round-trips to home', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'instinct');

    const noTarget = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Email someone', action: { type: 'email' } }), key,
    });
    expect(noTarget.status).toBe(400);
    expect(noTarget.json.error.message).toContain('action.target');

    const noAmount = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Buy ticket', risk: 'high', action: { type: 'spend', target: 'IRCTC' } }), key,
    });
    expect(noAmount.json.error.code).toBe('action_amount_required');

    const badLink = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Share', action: { type: 'share', target: 'x@example.com', link: 'javascript:alert(1)' } }), key,
    });
    expect(badLink.status).toBe(400);

    const ok = await hub.req('/api/agent/approvals', {
      ...post({
        title: 'Buy train ticket', risk: 'high',
        action: {
          type: 'spend', target: 'IRCTC', amount: 1499, currency: 'INR',
          reversibility: 'unknown', link: 'https://example.com/ticket',
        },
      }), key,
    });
    expect(ok.status).toBe(201);
    expect(ok.json.approval.action).toMatchObject({ type: 'spend', amount: 1499, currency: 'INR' });
    // Omitted expiry defaults to ~7 days, not never.
    const days = (new Date(ok.json.approval.expiresAt).getTime() - Date.now()) / 86400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);
    const home = await hub.req('/api/home', { cookie });
    expect(home.json.approvals[0].action.target).toBe('IRCTC');
  });
});

describe('trust policies (auto-approve low-risk only)', () => {
  it('matching low-risk auto-approves with audit + label; normal/high never do; revoke stops it', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const museKey = await hub.mintKey(cookie, 'muse');
    const duetKey = await hub.mintKey(cookie, 'duet');

    const policy = await hub.req('/api/approval-policies', {
      ...post({ agentSlug: 'muse', actionType: 'calendar' }), cookie,
    });
    expect(policy.status).toBe(201);
    expect(policy.json.policy).toMatchObject({ agentSlug: 'muse', actionType: 'calendar', maxRisk: 'low' });

    const auto = await hub.req('/api/agent/approvals', {
      ...post({
        title: 'Book 30m call', risk: 'low',
        action: { type: 'calendar', target: 'Sam, Tue 10:00', reversibility: 'reversible' },
      }), key: museKey,
    });
    expect(auto.json.approval).toMatchObject({ status: 'approved', autoApproved: true });
    expect(auto.json.approval.ownerNote).toContain('Auto-approved by policy');

    // Same agent/category but normal risk: waits.
    const normal = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Book flight hold', risk: 'normal', action: { type: 'calendar', target: 'Airline' } }),
      key: museKey,
    });
    expect(normal.json.approval.status).toBe('pending');
    // High risk low-category trick: waits.
    const high = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Book venue', risk: 'high', action: { type: 'calendar', target: 'Venue' } }),
      key: museKey,
    });
    expect(high.json.approval.status).toBe('pending');
    // Other agent, low risk: policy is Muse-only, waits.
    const other = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Book call', risk: 'low', action: { type: 'calendar', target: 'Sam' } }),
      key: duetKey,
    });
    expect(other.json.approval.status).toBe('pending');

    const audit = await hub.req('/api/audit?action=approval.auto_approved', { cookie });
    expect(audit.json.audit).toHaveLength(1);
    const inbox = await hub.req('/api/agent/inbox?since=0', { key: museKey });
    expect(inbox.json.messages.some((m: any) => m.body.includes('Auto-approved'))).toBe(true);

    // Agents cannot create policies.
    expect((await hub.req('/api/approval-policies', {
      ...post({ agentSlug: 'muse' }), key: museKey,
    })).status).toBe(401);

    const revoked = await hub.req(`/api/approval-policies/${policy.json.policy.id}`, {
      method: 'DELETE', cookie,
    });
    expect(revoked.json.policy.enabled).toBe(false);
    const after = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Book another call', risk: 'low', action: { type: 'calendar', target: 'Jo' } }),
      key: museKey,
    });
    expect(after.json.approval.status).toBe('pending');
  });
});

describe('home ETag, digest, pagination, expiry sweeper', () => {
  it('home revalidates with ETag/304 and digest counts the day', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    const req = await hub.req('/api/agent/approvals', { ...post({ title: 'Digest me', risk: 'low' }), key });
    await hub.req(`/api/approvals/${req.json.approval.id}/decide`, {
      ...post({ decision: 'approved' }), cookie,
    });

    const home = await hub.req('/api/home', { cookie });
    expect(home.status).toBe(200);
    expect(home.json.digest).toMatchObject({
      windowHours: 24, approvalsRequested: 1, decisionsMade: 1, autoApproved: 0,
    });
    const etag = home.headers.get('etag');
    expect(etag).toBeTruthy();
    const revalidated = await hub.req('/api/home', {
      cookie, headers: { 'if-none-match': etag! },
    });
    expect(revalidated.status).toBe(304);
    expect(revalidated.text).toBe('');
  });

  it('approvals and audit paginate by cursor', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    for (let i = 0; i < 5; i++) {
      await hub.req('/api/agent/approvals', { ...post({ title: `Request ${i}`, risk: 'low' }), key });
    }
    const page1 = await hub.req('/api/approvals?status=pending&limit=2', { cookie });
    expect(page1.json.approvals).toHaveLength(2);
    expect(page1.json.nextCursor).toBe(page1.json.approvals[1].id);
    const page2 = await hub.req(
      `/api/approvals?status=pending&limit=2&cursor=${page1.json.nextCursor}`, { cookie });
    expect(page2.json.approvals.map((a: any) => a.title)).toEqual(['Request 2', 'Request 3']);

    const audit1 = await hub.req('/api/audit?limit=2', { cookie });
    expect(audit1.json.audit).toHaveLength(2);
    const audit2 = await hub.req(`/api/audit?limit=2&beforeId=${audit1.json.nextCursor}`, { cookie });
    expect(audit2.json.audit[0].id).toBeLessThan(audit1.json.audit[1].id);
  });

  it('expiry sweeper marks expired, audits, notifies; queue excludes it', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    const req = await hub.req('/api/agent/approvals', {
      ...post({ title: 'Will expire', expiresAt: new Date(Date.now() + 50).toISOString() }), key,
    });
    await new Promise((r) => setTimeout(r, 80));
    const expired = await expireApprovals(hub.env.DB);
    expect(expired.map((a) => a.id)).toEqual([req.json.approval.id]);
    expect(expired[0].status).toBe('expired');
    // Second sweep is a no-op.
    expect(await expireApprovals(hub.env.DB)).toHaveLength(0);

    const home = await hub.req('/api/home', { cookie });
    expect(home.json.counts.pendingApprovals).toBe(0);
    const audit = await hub.req('/api/audit?action=approval.expired', { cookie });
    expect(audit.json.audit).toHaveLength(1);
    const inbox = await hub.req('/api/agent/inbox?since=0', { key });
    expect(inbox.json.messages.some((m: any) => m.body.includes('expired'))).toBe(true);
    expect(inbox.json.approvals[0].status).toBe('expired');
  });

  it('push status is honest when VAPID is unconfigured', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const status = await hub.req('/api/push/status', { cookie });
    expect(status.json).toMatchObject({ configured: false, subscriptions: 0 });
    expect(status.json.setup).toContain('npm run vapid');
  });
});

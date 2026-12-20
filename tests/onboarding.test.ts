import { describe, expect, it } from 'vitest';
import { onboardingTemplate } from '../src/server/hub';
import { makeHub } from './helpers';

describe('onboarding standing instructions: check faster', () => {
  it('instructs frequent checks, long-poll loop, routines, triggers, cadence report', () => {
    const t = onboardingTemplate('https://carnival.example.com', { slug: 'muse', name: 'Muse' });
    expect(t).toContain('as frequently as your platform allows');
    expect(t).toContain('every 5 minutes');
    expect(t).toContain('wait=20');
    expect(t).toContain('long-poll in a loop');
    expect(t).toContain('scheduled routine at the fastest cadence');
    expect(t).toContain('inbound address / email bridge');
    expect(t).toContain('heartbeat on every check-in');
    expect(t).toContain('reporting your actual check-in cadence');
    // Safety rules retained.
    expect(t).toContain('provenance="owner_instruction"');
    expect(t).toContain('Only the owner can decide approvals');
    expect(t).toContain('Claim a task before working');
  });

  it('serves the fast-check template from GET /api/agents/:id/onboarding', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const agents = await hub.req('/api/agents', { cookie });
    const muse = agents.json.agents.find((a: any) => a.slug === 'muse');
    const res = await hub.req(`/api/agents/${muse.id}/onboarding`, { cookie });
    expect(res.status).toBe(200);
    expect(res.json.template).toContain('every 5 minutes');
    expect(res.json.template).toContain('actual check-in cadence');
  });
});

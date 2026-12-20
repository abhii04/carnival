// Pre-publication security audit regressions (2026-12-20).
import { describe, expect, it } from 'vitest';
import { makeHub } from './helpers';
import { ipIsPrivate, validateInboundUrl } from '../src/server/notify';
import { serveAsset } from '../src/server/assets';

describe('artifact / handoff link schemes', () => {
  it('rejects javascript:/data: artifact links from agents', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    for (const url of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'https://user:pass@example.com/']) {
      const res = await hub.req('/api/agent/artifacts', {
        method: 'POST', key, body: JSON.stringify({ title: 'x', kind: 'link', url }),
      });
      expect(res.status, url).toBe(400);
    }
    const ok = await hub.req('/api/agent/artifacts', {
      method: 'POST', key, body: JSON.stringify({ title: 'x', kind: 'link', url: 'https://example.com/a' }),
    });
    expect(ok.status).toBe(201);
  });
});

describe('idempotency never stores secrets', () => {
  it('rotate-secret response is not persisted or replayed', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    await hub.req('/api/agent/inbound', {
      method: 'PUT', key,
      body: JSON.stringify({ url: 'https://93.184.216.34/hook' }),
    });
    const first = await hub.req('/api/agent/inbound/rotate-secret', {
      method: 'POST', key, headers: { 'idempotency-key': 'rot-1' }, body: '{}',
    });
    const second = await hub.req('/api/agent/inbound/rotate-secret', {
      method: 'POST', key, headers: { 'idempotency-key': 'rot-1' }, body: '{}',
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    // A fresh secret each time proves the first response was not stored/replayed.
    expect(second.json.secret).not.toBe(first.json.secret);
    const dump = await hub.req('/api/export', { cookie });
    expect(JSON.stringify(dump.json)).not.toContain(first.json.secret);
  });
});

describe('SSRF guard encodings', () => {
  it('refuses IPv4-mapped IPv6 in hex form and documentation ranges', async () => {
    expect(ipIsPrivate('::ffff:7f00:1')).toBe(true);
    expect(ipIsPrivate('::ffff:127.0.0.1')).toBe(true);
    expect(ipIsPrivate('192.0.2.1')).toBe(true);
    expect(ipIsPrivate('93.184.216.34')).toBe(false);
    await expect(validateInboundUrl('https://[::ffff:7f00:1]/hook')).rejects.toThrow(/private/);
    await expect(validateInboundUrl('https://2130706433/hook')).rejects.toThrow(/private/);
  });
});

describe('security headers', () => {
  it('API responses carry nosniff/frame/referrer headers and no CORS', async () => {
    const hub = makeHub();
    const res = await hub.req('/api/health');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('app shell carries a same-origin CSP', async () => {
    const assets = { fetch: async () => new Response('<html></html>', { status: 200 }) };
    const res = await serveAsset(assets, new Request('https://hub.test/'));
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-eval');
  });
});

describe('rate-limit identity', () => {
  it('ignores spoofed X-Forwarded-For for login limits', async () => {
    const hub = makeHub();
    await hub.setupOwner();
    let last = 0;
    for (let i = 0; i < 12; i++) {
      const res = await hub.req('/api/auth/login', {
        method: 'POST',
        headers: { 'x-forwarded-for': `198.51.100.${i}`, 'cf-connecting-ip': '203.0.113.9' },
        body: JSON.stringify({ password: 'wrong wrong wrong' }),
      });
      last = res.status;
    }
    expect(last).toBe(429);
  });
});

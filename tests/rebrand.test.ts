import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { makeHub } from './helpers';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('Carnival rebrand', () => {
  it('manifest and shell carry the Carnival name and installable icons', () => {
    const manifest = JSON.parse(read('public/manifest.webmanifest'));
    expect(manifest.name).toBe('Carnival');
    expect(manifest.short_name).toBe('Carnival');
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('/');
    expect(manifest.theme_color).toBe('#101012');
    expect(manifest.icons.some((i: any) => i.purpose === 'maskable')).toBe(true);
    expect(manifest.icons.map((i: any) => i.sizes)).toContain('512x512');

    const index = read('index.html');
    expect(index).toContain('<title>Carnival</title>');
    expect(index).toContain('apple-mobile-web-app-title" content="Carnival"');
    expect(index).toContain('/logo.svg');
    expect(read('public/logo.svg')).toContain('aria-label="Carnival"');
    expect(read('public/logo.svg')).toContain('ferris wheel emoji');
    expect(read('src/client/App.tsx')).toContain('🎡');
  });

  it('health, MCP and OAuth metadata report Carnival', async () => {
    const hub = makeHub();
    const health = await hub.req('/api/health');
    expect(health.json.service).toBe('carnival');

    const prm = await hub.req('/.well-known/oauth-protected-resource/mcp');
    expect(prm.json.resource_name).toBe('Carnival');

    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    const init = await hub.req('/mcp', {
      method: 'POST', key,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(init.json.result.serverInfo.name).toBe('carnival');
  });

  it('fresh instances default to the Carnival instance name', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const summary = await hub.req('/api/summary', { cookie });
    expect(summary.json.instance.name).toBe('Carnival');
  });
});

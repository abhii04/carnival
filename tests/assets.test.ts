import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assetCacheControl, assetContentType, serveAsset } from '../src/server/assets';

describe('asset MIME types (blank-screen regression)', () => {
  it('maps every shipped extension to a browser-acceptable type', () => {
    expect(assetContentType('/assets/index-abc.js')).toBe('text/javascript; charset=utf-8');
    expect(assetContentType('/assets/index-abc.css')).toBe('text/css; charset=utf-8');
    expect(assetContentType('/index.html')).toBe('text/html; charset=utf-8');
    expect(assetContentType('/logo.svg')).toBe('image/svg+xml');
    expect(assetContentType('/icons/icon-192.png')).toBe('image/png');
    expect(assetContentType('/manifest.webmanifest')).toBe('application/manifest+json; charset=utf-8');
    expect(assetContentType('/sw.js')).toBe('text/javascript; charset=utf-8');
  });

  it('treats / and extensionless SPA routes as HTML', () => {
    expect(assetContentType('/')).toBe('text/html; charset=utf-8');
    expect(assetContentType('/tasks/1')).toBe('text/html; charset=utf-8');
  });

  it('rewrites octet-stream upstream responses with correct headers', async () => {
    const assets = {
      fetch: async () => new Response('console.log(1)', {
        headers: { 'content-type': 'application/octet-stream' },
      }),
    };
    const res = await serveAsset(assets, new Request('https://x.test/assets/index-abc.js'));
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('cache-control')).toContain('immutable');
    expect(await res.text()).toBe('console.log(1)');
  });

  it('shell, service worker and manifest are no-cache; bundles immutable', () => {
    expect(assetCacheControl('/')).toBe('no-cache');
    expect(assetCacheControl('/index.html')).toBe('no-cache');
    expect(assetCacheControl('/sw.js')).toBe('no-cache');
    expect(assetCacheControl('/manifest.webmanifest')).toBe('no-cache');
    expect(assetCacheControl('/assets/index-abc.js')).toContain('immutable');
  });

  it('makes link-preview image URLs absolute for the serving origin', async () => {
    const shell = '<html><head>'
      + '<meta property="og:image" content="/icons/icon-512.png" />'
      + '<meta name="twitter:image" content="/icons/icon-512.png" />'
      + '</head><body></body></html>';
    const assets = {
      fetch: async () => new Response(shell, {
        headers: { 'content-type': 'text/html', 'content-length': String(shell.length) },
      }),
    };
    const res = await serveAsset(assets, new Request('https://hub.example.test/'));
    const html = await res.text();
    expect(html).toContain('property="og:image" content="https://hub.example.test/icons/icon-512.png"');
    expect(html).toContain('name="twitter:image" content="https://hub.example.test/icons/icon-512.png"');
    expect(html).toContain('property="og:url" content="https://hub.example.test/"');
    expect(html).not.toContain('content="/icons/icon-512.png"');
    expect(res.headers.get('content-length')).toBeNull();
  });

  it('service worker cache is carnival-v4', () => {
    const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
    expect(sw).toContain("const CACHE = 'carnival-v4'");
  });
});

// Test harness: runs the real Hono app against node:sqlite behind a D1-shaped adapter,
// with the real migration applied. No mocks of hub logic.
import { createRequire } from 'node:module';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
import { readFileSync, readdirSync } from 'node:fs';
import { app } from '../src/server/app';
import type { Env } from '../src/server/hub';

function d1Adapter(db: any): D1Database {
  const wrap = (sql: string, params: any[] = []): any => ({
    bind: (...args: any[]) => wrap(sql, args),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => { db.prepare(sql).run(...params); return { success: true }; },
  });
  return { prepare: (sql: string) => wrap(sql) } as unknown as D1Database;
}

export interface TestHub {
  env: Env;
  req: (path: string, init?: RequestInit & { cookie?: string; key?: string }) => Promise<{
    status: number; json: any; headers: Headers; text: string; cookies: string;
  }>;
  setupOwner: () => Promise<string>; // returns session cookie header value
  mintKey: (cookie: string, slug: string, scopes?: string[]) => Promise<string>;
}

let ipCounter = 0;

export function makeHub(): TestHub {
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
    if (file.endsWith('.sql')) {
      db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
    }
  }
  const env: Env = { DB: d1Adapter(db) };
  const ip = `10.0.0.${++ipCounter}`; // unique IP per hub so login rate limits don't leak across tests

  async function req(path: string, init: RequestInit & { cookie?: string; key?: string } = {}) {
    const headers = new Headers(init.headers);
    headers.set('cf-connecting-ip', ip);
    headers.set('x-requested-with', 'agent-hub');
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    if (init.cookie) headers.set('cookie', init.cookie);
    if (init.key) headers.set('authorization', `Bearer ${init.key}`);
    const res = await app.request(`http://hub.test${path}`, { ...init, headers }, env, {
      waitUntil: () => undefined, passThroughOnException: () => undefined,
    } as any);
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    const cookies = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    return { status: res.status, json, headers: res.headers, text, cookies };
  }

  async function setupOwner(): Promise<string> {
    const res = await req('/api/setup', {
      method: 'POST', body: JSON.stringify({ password: 'correct horse battery' }),
    });
    if (res.status !== 201) throw new Error(`setup failed: ${res.status} ${JSON.stringify(res.json)}`);
    const setCookie = res.headers.get('set-cookie') ?? '';
    return setCookie.split(';')[0];
  }

  async function mintKey(cookie: string, slug: string, scopes?: string[]): Promise<string> {
    const agents = await req('/api/agents', { cookie });
    const agent = agents.json.agents.find((a: any) => a.slug === slug);
    const res = await req(`/api/agents/${agent.id}/keys`, {
      method: 'POST', cookie, body: JSON.stringify({ name: 'test', scopes }),
    });
    if (res.status !== 201) throw new Error(`mint failed: ${JSON.stringify(res.json)}`);
    return res.json.key.key;
  }

  return { env, req, setupOwner, mintKey };
}

import { describe, expect, it } from 'vitest';
import { makeHub, type TestHub } from './helpers';

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(new Uint8Array(digest)) };
}

function form(fields: Record<string, string | string[]>): RequestInit {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) v.forEach((item) => body.append(k, item));
    else body.set(k, v);
  }
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  };
}

async function register(hub: TestHub) {
  const res = await hub.req('/oauth/register', {
    method: 'POST',
    body: JSON.stringify({
      redirect_uris: [REDIRECT],
      client_name: 'Claude',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  expect(res.status).toBe(201);
  return res.json.client_id as string;
}

function authorizeQuery(clientId: string, challenge: string) {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: 'state-123',
    scope: 'inbox:read messages:write tasks:read tasks:write approvals:write artifacts:write heartbeat:write offline_access',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: 'http://hub.test/mcp',
  });
  return q;
}

/** Drive login (if needed) + consent; returns the authorization code. */
async function consentCode(hub: TestHub, clientId: string, challenge: string, cookie?: string) {
  const q = authorizeQuery(clientId, challenge);
  const page = await hub.req(`/oauth/authorize?${q}`, { cookie });
  expect(page.status).toBe(200);
  const csrf = page.text.match(/name="csrf" value="([^"]+)"/)?.[1];
  expect(csrf).toBeTruthy();
  const csrfCookie = page.cookies;
  const base: Record<string, string> = {
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT,
    state: 'state-123', scope: q.get('scope')!, code_challenge: challenge,
    code_challenge_method: 'S256', resource: 'http://hub.test/mcp', csrf: csrf!,
  };
  let sessionCookie = cookie;
  if (!sessionCookie) {
    const login = await hub.req('/oauth/authorize', {
      ...form({ ...base, action: 'login', password: 'correct horse battery' }),
      cookie: csrfCookie,
    });
    expect(login.status).toBe(200);
    expect(login.text).toContain('Approve connection');
    expect(login.text).toContain('Claude Duet');
    sessionCookie = login.cookies;
    // The consent page re-issues the CSRF cookie; use the newest one.
    const loginCsrf = login.text.match(/name="csrf" value="([^"]+)"/)?.[1];
    base.csrf = loginCsrf!;
    const consent = await hub.req('/oauth/authorize', {
      ...form({
        ...base, action: 'consent', decision: 'approve', agent_id: '2',
        scopes: ['inbox:read', 'messages:write', 'heartbeat:write'],
      }),
      cookie: sessionCookie,
    });
    expect(consent.status).toBe(302);
    const location = new URL(consent.headers.get('location')!);
    expect(location.searchParams.get('state')).toBe('state-123');
    expect(location.searchParams.get('iss')).toBe('http://hub.test');
    return location.searchParams.get('code')!;
  }
  const consent = await hub.req('/oauth/authorize', {
    ...form({
      ...base, action: 'consent', decision: 'approve', agent_id: '2',
      scopes: ['inbox:read', 'messages:write', 'heartbeat:write'],
    }),
    cookie: `${sessionCookie}; ${csrfCookie}`,
  });
  expect(consent.status).toBe(302);
  return new URL(consent.headers.get('location')!).searchParams.get('code')!;
}

async function exchange(hub: TestHub, clientId: string, code: string, verifier: string) {
  return hub.req('/oauth/token', form({
    grant_type: 'authorization_code', client_id: clientId, code,
    redirect_uri: REDIRECT, code_verifier: verifier,
  }));
}

describe('OAuth 2.1 for MCP', () => {
  it('serves discovery metadata and 401 WWW-Authenticate', async () => {
    const hub = makeHub();
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await hub.req(path);
      expect(res.status).toBe(200);
      expect(res.json.resource).toBe('http://hub.test/mcp');
      expect(res.json.authorization_servers).toEqual(['http://hub.test']);
      expect(res.json.bearer_methods_supported).toContain('header');
      expect(res.json.scopes_supported).toContain('inbox:read');
    }
    const as = await hub.req('/.well-known/oauth-authorization-server');
    expect(as.status).toBe(200);
    expect(as.json.issuer).toBe('http://hub.test');
    expect(as.json.authorization_endpoint).toBe('http://hub.test/oauth/authorize');
    expect(as.json.token_endpoint).toBe('http://hub.test/oauth/token');
    expect(as.json.registration_endpoint).toBe('http://hub.test/oauth/register');
    expect(as.json.response_types_supported).toEqual(['code']);
    expect(as.json.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(as.json.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.json.token_endpoint_auth_methods_supported).toContain('none');
    expect(as.json.scopes_supported).toContain('offline_access');

    const unauth = await hub.req('/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toContain(
      'resource_metadata="http://hub.test/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it('registers clients via DCR and rejects bad redirect URIs', async () => {
    const hub = makeHub();
    const clientId = await register(hub);
    expect(clientId).toMatch(/^ahc_/);
    const bad = await hub.req('/oauth/register', {
      method: 'POST',
      body: JSON.stringify({ redirect_uris: ['http://evil.example/callback'] }),
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe('invalid_redirect_uri');
  });

  it('runs login + consent + PKCE exchange; MCP acts as the chosen agent', async () => {
    const hub = makeHub();
    await hub.setupOwner();
    const clientId = await register(hub);
    const { verifier, challenge } = await pkce();
    const code = await consentCode(hub, clientId, challenge);

    const wrong = await exchange(hub, clientId, code, 'wrong-verifier-wrong-verifier-wrong');
    expect(wrong.status).toBe(400);
    expect(wrong.json.error).toBe('invalid_grant');

    // Code is single-use: even the right verifier cannot replay it.
    const replay = await exchange(hub, clientId, code, verifier);
    expect(replay.status).toBe(400);
    expect(replay.json.error).toBe('invalid_grant');

    const second = await pkce();
    const code2 = await consentCode(hub, clientId, second.challenge);
    const tokens = await exchange(hub, clientId, code2, second.verifier);
    expect(tokens.status).toBe(200);
    expect(tokens.json.token_type).toBe('Bearer');
    expect(tokens.json.expires_in).toBe(3600);
    expect(tokens.json.refresh_token).toBeTruthy();
    expect(tokens.json.scope).toContain('inbox:read');

    const init = await hub.req('/mcp', {
      method: 'POST', key: tokens.json.access_token,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    expect(init.status).toBe(200);
    expect(init.json.result.serverInfo.name).toBe('carnival');

    const tools = await hub.req('/mcp', {
      method: 'POST', key: tokens.json.access_token,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const names = tools.json.result.tools.map((t: any) => t.name);
    expect(names).toContain('hub_inbox');
    expect(names).not.toContain('hub_create_task'); // tasks:write was not granted

    const post = await hub.req('/mcp', {
      method: 'POST', key: tokens.json.access_token,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'hub_post_message', arguments: { body: '@Muse hello from Duet via OAuth' } },
      }),
    });
    expect(post.json.result.isError).toBe(false);
    expect(post.json.result.structuredContent.author.slug).toBe('duet');

    // REST accepts the OAuth token too.
    const inbox = await hub.req('/api/agent/inbox?since=0', { key: tokens.json.access_token });
    expect(inbox.status).toBe(200);
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const clientId = await register(hub);
    const { verifier, challenge } = await pkce();
    const code = await consentCode(hub, clientId, challenge, cookie);
    const tokens = await exchange(hub, clientId, code, verifier);
    expect(tokens.status).toBe(200);

    const refreshed = await hub.req('/oauth/token', form({
      grant_type: 'refresh_token', client_id: clientId,
      refresh_token: tokens.json.refresh_token,
    }));
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.access_token).not.toBe(tokens.json.access_token);
    expect(refreshed.json.refresh_token).not.toBe(tokens.json.refresh_token);

    const reuse = await hub.req('/oauth/token', form({
      grant_type: 'refresh_token', client_id: clientId,
      refresh_token: tokens.json.refresh_token,
    }));
    expect(reuse.status).toBe(400);
    expect(reuse.json.error).toBe('invalid_grant');

    // Family revoked: the rotated refresh token is dead too.
    const afterReuse = await hub.req('/oauth/token', form({
      grant_type: 'refresh_token', client_id: clientId,
      refresh_token: refreshed.json.refresh_token,
    }));
    expect(afterReuse.status).toBe(400);
    expect(afterReuse.json.error).toBe('invalid_grant');
  });

  it('API-key auth still works alongside OAuth', async () => {
    const hub = makeHub();
    const cookie = await hub.setupOwner();
    const key = await hub.mintKey(cookie, 'muse');
    const res = await hub.req('/mcp', {
      method: 'POST', key,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(200);
    expect(res.json.result.tools.length).toBeGreaterThan(0);
  });

  it('rejects authorize requests without PKCE or with unregistered redirect', async () => {
    const hub = makeHub();
    await hub.setupOwner();
    const clientId = await register(hub);
    const { challenge } = await pkce();
    const noPkce = authorizeQuery(clientId, challenge);
    noPkce.delete('code_challenge');
    noPkce.delete('code_challenge_method');
    const res = await hub.req(`/oauth/authorize?${noPkce}`);
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe('invalid_request');

    const badRedirect = authorizeQuery(clientId, challenge);
    badRedirect.set('redirect_uri', 'https://evil.example/callback');
    const res2 = await hub.req(`/oauth/authorize?${badRedirect}`);
    expect(res2.status).toBe(400);
    expect(res2.json.error).toBe('invalid_request');
  });
});

#!/usr/bin/env node
// End-to-end smoke test against a running hub (wrangler dev or deployed).
// Usage: SMOKE_BASE=http://127.0.0.1:8787 node scripts/smoke.mjs
// Expects a FRESH database (first-run setup not yet done).
const BASE = process.env.SMOKE_BASE ?? 'http://127.0.0.1:8787';
let cookie = '';

async function req(path, { method = 'GET', body, key, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-requested-with': 'agent-hub',
      ...(cookie ? { cookie } : {}),
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, headers: res.headers };
}

function check(name, cond, extra = '') {
  if (!cond) { console.error(`FAIL ${name} ${extra}`); process.exit(1); }
  console.log(`PASS ${name}`);
}

const health = await req('/api/health');
check('health', health.status === 200 && health.json.ok);

const setup = await req('/api/setup', {
  method: 'POST', body: { password: 'smoke-test-password', instanceName: 'Smoke Hub' },
});
check('owner setup', setup.status === 201, JSON.stringify(setup.json));
cookie = (setup.headers.get('set-cookie') ?? '').split(';')[0];
check('session cookie issued', cookie.startsWith('ah_session='));

const agents = await req('/api/agents', {});
check('default agents', agents.json.agents.map((a) => a.slug).join(',') === 'muse,duet,instinct');
const bySlug = Object.fromEntries(agents.json.agents.map((a) => [a.slug, a]));

async function mint(slug) {
  const res = await req(`/api/agents/${bySlug[slug].id}/keys`, { method: 'POST', body: { name: 'smoke' } });
  check(`mint ${slug} key`, res.status === 201);
  return res.json.key.key;
}
const museKey = await mint('muse');
const duetKey = await mint('duet');
const instinctKey = await mint('instinct');

// Agent posts via REST; owner task for Duet; Duet claims+completes via MCP.
const posted = await req('/api/agent/messages', {
  method: 'POST', key: museKey, body: { body: '@Duet smoke test ping' },
});
check('agent REST message', posted.status === 201);

const task = await req('/api/tasks', {
  method: 'POST', body: { title: 'Smoke task', assigneeSlug: 'duet', acceptanceCriteria: 'completed via MCP' },
});
check('owner creates task', task.status === 201);
const taskId = task.json.task.id;

async function rpc(key, method, params, id = 1) {
  return req('/mcp', { method: 'POST', key, body: { jsonrpc: '2.0', id, method, params } });
}
const init = await rpc(duetKey, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
check('MCP initialize', init.json.result.serverInfo.name === 'carnival');
const tools = await rpc(duetKey, 'tools/list', undefined, 2);
check('MCP tools/list', tools.json.result.tools.some((t) => t.name === 'hub_handoff_task'));
const claim = await rpc(duetKey, 'tools/call', { name: 'hub_claim_task', arguments: { taskId } }, 3);
check('MCP claim', claim.json.result.structuredContent.status === 'claimed');
const complete = await rpc(duetKey, 'tools/call', {
  name: 'hub_complete_task', arguments: { taskId, result: 'smoke done' },
}, 4);
check('MCP complete', complete.json.result.structuredContent.status === 'done');

// Approval round-trip with Instinct.
const approval = await req('/api/agent/approvals', {
  method: 'POST', key: instinctKey, body: { title: 'Smoke approval?', detail: 'round-trip' },
});
check('approval requested', approval.status === 201);
const decided = await req(`/api/approvals/${approval.json.approval.id}/decide`, {
  method: 'POST', body: { decision: 'approved', note: 'smoke ok' },
});
check('owner approves', decided.json.approval.status === 'approved');
const inbox = await req('/api/agent/inbox', { key: instinctKey });
check('agent sees approval decision',
  inbox.json.approvals[0].status === 'approved'
  && inbox.json.messages.some((m) => m.body.includes('approved')));

// PWA shell + manifest served.
const home = await fetch(`${BASE}/`);
check('PWA shell served', home.status === 200 && (await home.text()).includes('Carnival'));
const manifest = await fetch(`${BASE}/manifest.webmanifest`);
check('PWA manifest served', manifest.status === 200);

console.log('\nAll smoke checks passed.');

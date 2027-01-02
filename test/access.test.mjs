import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import {
  discoverOAuthProtectedResourceMetadata, discoverAuthorizationServerMetadata,
  registerClient, startAuthorization, exchangeAuthorization, refreshAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { openStore } from '../src/store.mjs';
import { createAgoraServer } from '../src/http.mjs';
import { bridge } from '../src/agora-bridge.mjs';
import { siteOrigin } from '../src/auth.mjs';

const password = 'Abc123'; // Synthetic, local fixture only.
const headers = { Authorization: 'bEaReR ' + password, 'Content-Type': 'application/json' };
const projects = '/api/v1/projects';
async function serve(t, options = {}) {
  const store = openStore(':memory:');
  const server = createAgoraServer(store, { tokens: [password], ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  return 'http://127.0.0.1:' + server.address().port;
}

test('SDK OAuth discovery, registration, consent, PKCE, one-use codes, rotation, expiry and restart', async t => {
  let now = Date.now();
  const prefixedPassword = 'agora_at_existing';
  const base = await serve(t, { now: () => now, tokens: [password, prefixedPassword] });
  const resource = base + '/mcp';
  const pm = await discoverOAuthProtectedResourceMetadata(resource);
  assert.equal(pm.resource, resource);
  const issuer = pm.authorization_servers[0];
  const metadata = await discoverAuthorizationServerMetadata(issuer);
  assert.ok(metadata.code_challenge_methods_supported.includes('S256'));
  const redirectUri = base + '/callback';
  const register = uri => registerClient(issuer, { metadata, clientMetadata: {
    client_name: 'SDK <b>sample</b>', redirect_uris: [uri], token_endpoint_auth_method: 'none',
    response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'],
  } });
  await assert.rejects(register('http://remote.example.org/callback'));
  const clientInformation = await register(redirectUri);
  const opts = { metadata, clientInformation, resource };
  async function authorize() {
    const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
      ...opts, redirectUrl: redirectUri, state: 'check', scope: 'agora',
    });
    const html = await (await fetch(authorizationUrl)).text();
    assert.ok(html.includes('&lt;b&gt;sample') && !html.includes(password));
    const request = html.match(/name="request" value="([^"]+)"/)[1];
    const consent = value => fetch(base + '/consent', {
      method: 'POST', headers: { Origin: base }, redirect: 'manual', body: new URLSearchParams({ request, password: value }),
    });
    assert.equal((await consent('incorrect')).status, 401);
    const res = await consent(password);
    assert.equal(res.status, 303);
    const redirect = new URL(res.headers.get('location'));
    assert.equal(redirect.searchParams.get('state'), 'check');
    assert.equal((await consent(password)).status, 400);
    return { ...opts, codeVerifier, redirectUri, authorizationCode: redirect.searchParams.get('code') };
  }
  const code = await authorize();
  await assert.rejects(exchangeAuthorization(issuer, { ...code, codeVerifier: 'x'.repeat(48) }));
  await assert.rejects(exchangeAuthorization(issuer, { ...code, redirectUri: base + '/other' }));
  await assert.rejects(exchangeAuthorization(issuer, { ...code, resource: base + '/other' }));
  const pair = await Promise.allSettled([exchangeAuthorization(issuer, code), exchangeAuthorization(issuer, code)]);
  assert.equal(pair.filter(p => p.status === 'fulfilled').length, 1, JSON.stringify(pair.map(p => p.reason?.message)));
  const token = pair.find(p => p.status === 'fulfilled').value;
  const ping = async (value, server = base) => (await fetch(server + '/mcp', {
    method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + value, Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })).status;
  assert.equal(await ping(token.access_token), 200);
  const refresh = value => refreshAuthorization(issuer, { ...opts, refreshToken: value });
  const next = await refresh(token.refresh_token);
  assert.notEqual(token.refresh_token, next.refresh_token);
  await assert.rejects(refresh(token.refresh_token));
  assert.equal(await ping(token.access_token), 401);
  assert.equal(await ping(next.access_token), 200);
  const restarted = await serve(t, { tokens: ['New456'] });
  for (let i = 0; i < 12; i++) assert.equal(await ping(next.access_token, restarted), 401);
  assert.equal(await ping(password, restarted), 401);
  assert.equal(await ping('New456', restarted), 200);
  const late = await authorize();
  now += 121_000;
  await assert.rejects(exchangeAuthorization(issuer, late));
  now += 3600_000;
  for (let i = 0; i < 12; i++) assert.equal(await ping(next.access_token), 401);
  assert.equal(await ping(password), 200);
  assert.equal(await ping(prefixedPassword), 200, 'an existing password may share the base token prefix');
  const login = () => fetch(base + '/login', {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const session = await login();
  assert.equal(session.status, 200);
  const cookie = session.headers.get('set-cookie').split(';')[0];
  for (let i = 0; i < 10; i++) assert.equal(await ping(prefixedPassword + '-wrong'), 401);
  assert.equal(await ping(prefixedPassword + '-wrong'), 429, 'wrong static passwords still consume the retry allowance');
  assert.equal(await ping(prefixedPassword), 200, 'correct static passwords remain usable');
  assert.equal((await login()).status, 200);
  assert.equal(await ping(prefixedPassword + '-wrong'), 429, 'successful login does not clear the shared failure bucket');
  assert.equal((await fetch(base + projects, { headers: { Cookie: cookie } })).status, 200);
  const refreshed = await refresh(next.refresh_token);
  assert.equal(await ping(refreshed.access_token), 200);
  now += 61_000;
  assert.equal(await ping(prefixedPassword), 200);
  now += 31 * 86400_000;
  const afterThirtyDays = await refresh(refreshed.refresh_token);
  now += 180 * 86400_000 - 1;
  const sliding = await refresh(afterThirtyDays.refresh_token);
  now += 180 * 86400_000;
  await assert.rejects(refresh(sliding.refresh_token));
});

test('REST and browser session share data, pagination, strict validation, idempotency and logout', async t => {
  const base = await serve(t);
  const post = (url, body, h = headers) => fetch(base + url, { method: 'POST', headers: h, body: JSON.stringify(body) });
  const read = async url => (await fetch(base + url, { headers })).json();
  const browser = { Origin: base, 'Content-Type': 'application/json' };
  const login = await post('/login', { password }, browser);
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.ok(!cookie.includes(password));
  browser.Cookie = cookie.split(';')[0];
  assert.equal((await post(projects, { id: 'a', name: 'A' }, browser)).status, 201);
  assert.deepEqual((await read(projects)).projects.map(p => p.id), ['a']);
  const topics = projects + '/a/topics';
  assert.equal((await post(topics, { id: 'b', title: 'B' })).status, 201);
  assert.equal((await read(topics)).topics[0].id, 'b');
  const path = topics + '/b';
  const messages = path + '/messages';
  const data = { author_name: 'A', body_md: '# 🌳\r\n<script>alert(1)</script>', idempotency_key: 'k' };
  assert.equal((await post(messages, { ...data, unexpected: 1 })).status, 400);
  assert.equal((await post(messages, data, { ...browser, Origin: 'https://other.example.org' })).status, 403);
  const first = await (await post(messages, data)).json();
  assert.ok(first.message.id && !first.message.body_md && first.next.includes('message ID'));
  assert.equal((await (await post(messages, data, browser)).json()).deduplicated, true);
  assert.equal((await post(messages, { ...data, body_md: 'different' })).status, 409);
  for (let i = 0; i < 5; i++) {
    const res = await post(messages, { author_name: 'B', body_md: 'reply ' + i, reply_to_ids: [first.message.id] }, browser);
    assert.equal(res.status, 201);
  }
  let cursor = 0;
  const seen = [];
  for (let i = 0; i < 5; i++) {
    const page = await read(path + '/catch-up?limit=2&after_message_id=' + cursor);
    assert.equal(page.project, undefined);
    seen.push(...page.messages.map(m => m.id));
    cursor = page.next_after_id;
    if (!page.has_more) break;
  }
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6]);
  assert.equal((await read(path + '/catch-up?after_message_id=1&include_summary=true')).project.name, 'A');
  const md = await (await fetch(base + path + '/export.md', { headers: browser })).text();
  assert.ok(md.includes(data.body_md) && !md.includes(password));
  assert.equal((await post('/logout', {}, browser)).status, 200);
  assert.equal((await fetch(base + projects, { headers: browser })).status, 401);
  assert.equal((await fetch(base + projects, { headers })).status, 200);
});

test('RPC parse errors are distinct from REST errors, wrong type, size and authentication', async t => {
  const base = await serve(t);
  const post = (path, body, h = headers) => fetch(base + path, { method: 'POST', headers: h, body });
  for (const body of ['{', '']) {
    const r = await post('/mcp', body);
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  assert.equal((await (await post(projects, '{')).json()).error, 'INVALID_JSON');
  assert.equal((await post('/mcp', '{', {})).status, 401);
  assert.equal((await post('/mcp', '{', { Authorization: headers.Authorization })).status, 415);
  assert.equal((await post('/mcp', 'a'.repeat(2097153))).status, 413);
});

test('reject insecure public URLs and throttle password failures temporarily', async t => {
  for (const bad of ['http://example.org', 'https://u@example.org', 'https://example.org/path']) {
    assert.throws(() => siteOrigin(bad));
  }
  let clock = Date.now();
  const base = await serve(t, { now: () => clock });
  const attempt = () => fetch(base + projects, { headers: { Authorization: 'Bearer wrong' } });
  for (let i = 0; i < 10; i++) assert.equal((await attempt()).status, 401);
  assert.equal((await attempt()).status, 429);
  clock += 61_000;
  assert.equal((await fetch(base + projects, { headers })).status, 200);
});

test('stdio notifications stay silent, empty request responses produce one JSON-RPC error each', async t => {
  let n = 0;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead([202, 204, 202, 204, 200][n++]).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const lines = [undefined, undefined, 1, 2, 3].map(id => JSON.stringify({
    jsonrpc: '2.0', method: id ? 'ping' : 'notifications/initialized', id,
  }) + '\n');
  const out = new PassThrough();
  await bridge(Readable.from(lines), out, 'http://127.0.0.1:' + server.address().port, password);
  const replies = out.read().toString().trim().split(/\r?\n/).map(s => JSON.parse(s));
  assert.deepEqual(replies.map(r => [r.id, r.error.code]), [[1, -32002], [2, -32002], [3, -32002]]);
});

test('web sessions expire independently and OAuth rejection produces no grant', async t => {
  let now = Date.now();
  const base = await serve(t, { now: () => now });
  const login = await fetch(base + '/login', {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const cookie = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  const read = path => fetch(base + path, { headers: cookie });
  assert.equal((await read(projects)).status, 200);
  assert.equal((await read('/mcp')).status, 401);
  now += 7 * 86400_000;
  assert.equal((await read(projects)).status, 401);
  assert.equal((await fetch(base + projects, { headers })).status, 200);

  const metadata = await discoverAuthorizationServerMetadata(base);
  const redirectUrl = base + '/return';
  const clientInformation = await registerClient(base, { metadata, clientMetadata: {
    redirect_uris: [redirectUrl], token_endpoint_auth_method: 'client_secret_post',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
  } });
  const { authorizationUrl } = await startAuthorization(base, {
    metadata, clientInformation, redirectUrl, state: 'test-reject',
  });
  const page = await fetch(authorizationUrl);
  assert.equal(page.headers.get('referrer-policy'), 'strict-origin');
  const request = (await page.text()).match(/name="request" value="([^"]+)"/)[1];
  const deny = origin => fetch(base + '/consent', {
    method: 'POST', headers: { Origin: origin }, redirect: 'manual', body: new URLSearchParams({ request, deny: 'yes' }),
  });
  assert.equal((await deny('null')).status, 403);
  const rejected = await deny(base);
  assert.equal(rejected.status, 303);
  const params = new URL(rejected.headers.get('location')).searchParams;
  assert.equal(params.get('error'), 'access_denied');
  assert.equal(params.get('state'), 'test-reject');
  assert.ok(!params.has('code'));
  assert.equal((await deny(base)).status, 400);
});

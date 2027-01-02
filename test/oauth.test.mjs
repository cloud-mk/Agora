import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { discoverAuthorizationServerMetadata, registerClient, startAuthorization,
  exchangeAuthorization, refreshAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import { openStore } from '../src/store.mjs';
import { createAgoraServer } from '../src/http.mjs';
import { backupDatabase, restoreDatabase } from '../src/backup.mjs';
import { credentialHash } from '../src/oauth.mjs';
import { testDirectory } from './helpers/temp.mjs';

const password = 'OAuthFixture902';
async function client(base, method = 'none') {
  const metadata = await discoverAuthorizationServerMetadata(base);
  const clientInformation = await registerClient(base, { metadata, clientMetadata: {
    client_name: 'Persistence fixture', redirect_uris: [base + '/callback'], token_endpoint_auth_method: method,
    response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'],
  } });
  return { metadata, clientInformation, resource: base + '/mcp' };
}
async function code(base, options, beforeConsent) {
  const started = await startAuthorization(base, { ...options, redirectUrl: base + '/callback', scope: 'agora' });
  const html = await (await fetch(started.authorizationUrl)).text();
  const request = html.match(/name="request" value="([^"]+)"/)[1];
  await beforeConsent?.();
  const response = await fetch(base + '/consent', { method: 'POST', redirect: 'manual', headers: { Origin: base },
    body: new URLSearchParams({ request, password }) });
  assert.equal(response.status, 303);
  return { ...options, redirectUri: base + '/callback', codeVerifier: started.codeVerifier,
    authorizationCode: new URL(response.headers.get('location')).searchParams.get('code') };
}
const authorize = async (base, options) => exchangeAuthorization(base, await code(base, options));
const refresh = (base, options, token) => refreshAuthorization(base, { ...options, refreshToken: token });
async function ping(base, token) {
  return (await fetch(base + '/mcp', { method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })).status;
}

test('revoking a client while consent is open prevents code issuance and permits a fresh authorization', async t => {
  const s = openStore(':memory:');
  const server = createAgoraServer(s, { tokens: [password] });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); s.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const options = await client(base);
  const started = await startAuthorization(base, { ...options, redirectUrl: base + '/callback', scope: 'agora' });
  const html = await (await fetch(started.authorizationUrl)).text();
  const request = html.match(/name="request" value="([^"]+)"/)[1];
  s.oauth.revokeClient(options.clientInformation.client_id);
  const response = await fetch(base + '/consent', { method: 'POST', redirect: 'manual', headers: { Origin: base },
    body: new URLSearchParams({ request, password }) });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('location'), null);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM oauth_grants').get().n, 0);
  assert.equal(await ping(base, (await authorize(base, options)).access_token), 200);
});

test('correct passwords remain usable across shared-source failures without resetting the error bucket', async t => {
  const s = openStore(':memory:');
  let now = Date.now();
  const server = createAgoraServer(s, { tokens: [password], now: () => now });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); s.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const options = await client(base), token = await authorize(base, options);
  const login = () => fetch(base + '/login', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }) });
  const originalSession = await login(), cookie = originalSession.headers.get('set-cookie').split(';')[0];
  const api = () => fetch(base + '/api/v1/projects', { headers: { Authorization: 'Bearer ' + password } });
  let wrongNumber = 0;
  const wrong = () => fetch(base + '/api/v1/projects', { headers: { Authorization: 'Bearer incorrect',
    'User-Agent': 'shared-proxy-client-' + ++wrongNumber, 'X-Forwarded-For': '192.0.2.' + wrongNumber, 'X-Real-IP': '198.51.100.' + wrongNumber } });
  for (let i = 0; i < 10; i++) assert.equal((await wrong()).status, 401);
  assert.equal((await wrong()).status, 429, 'forwarded headers must not change the failure source');
  assert.equal((await login()).status, 200, 'correct browser login survives other clients failures');
  assert.equal((await wrong()).status, 429, 'successful login must not reset other clients failures');
  assert.equal((await api()).status, 200);
  assert.equal(await ping(base, password), 200, 'static Bearer MCP remains usable');
  const fresh = await authorize(base, options);
  assert.equal(await ping(base, fresh.access_token), 200, 'valid consent can still issue a working token');
  assert.equal((await wrong()).status, 429, 'correct consent and Bearer requests do not reset failures');
  assert.equal((await fetch(base + '/api/v1/projects', { headers: { Cookie: cookie } })).status, 200);
  assert.equal(await ping(base, token.access_token), 200, 'existing OAuth access is unchanged');
  assert.equal((await fetch(base + '/login', { method: 'POST', headers: { Origin: 'https://untrusted.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }) })).status, 403, 'source validation still applies to correct passwords');
  now += 61_000;
  for (let i = 0; i < 5; i++) assert.equal((await wrong()).status, 401);
  assert.equal((await api()).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await wrong()).status, 401);
  assert.equal((await wrong()).status, 429, 'a correct password also preserves a partially filled failure bucket');
  now += 3_600_000;
  for (let i = 0; i < 10; i++) assert.equal((await wrong()).status, 401);
  assert.equal(await ping(base, token.access_token), 401, 'expired OAuth cannot fall back to static authentication');
  assert.equal((await wrong()).status, 429);
  assert.equal((await api()).status, 200);
});

test('persistent OAuth stores only credential hashes, authenticates confidential clients and rolls back refresh failures', async t => {
  const s = openStore(':memory:');
  let now = Date.now();
  const server = createAgoraServer(s, { tokens: [password], now: () => now });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); s.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const options = await client(base, 'client_secret_post');
  assert.equal(options.clientInformation.client_secret_expires_at, 0);
  const token = await authorize(base, options);
  const dump = JSON.stringify({ clients: s.db.prepare('SELECT * FROM oauth_clients').all(), grants: s.db.prepare('SELECT * FROM oauth_grants').all() });
  for (const secret of [options.clientInformation.client_secret, token.access_token, token.refresh_token]) assert.ok(!dump.includes(secret));
  assert.ok(dump.includes(credentialHash(token.refresh_token)));
  const wrong = { ...options, clientInformation: { ...options.clientInformation, client_secret: 'wrong' } };
  await assert.rejects(refresh(base, wrong, token.refresh_token));
  s.db.exec("CREATE TRIGGER failed_rotation BEFORE INSERT ON oauth_grants BEGIN SELECT RAISE(ABORT,'injected failure'); END");
  await assert.rejects(refresh(base, options, token.refresh_token));
  assert.equal(await ping(base, token.access_token), 200, 'failed rotation keeps the previous grant');
  s.db.exec('DROP TRIGGER failed_rotation');
  now += 31 * 86_400_000;
  const rotated = await refresh(base, options, token.refresh_token);
  assert.equal(await ping(base, rotated.access_token), 200);
  const pair = await Promise.allSettled([refresh(base, options, rotated.refresh_token), refresh(base, options, rotated.refresh_token)]);
  assert.equal(pair.filter(p => p.status === 'fulfilled').length, 1);
  const current = pair.find(p => p.status === 'fulfilled').value;
  const pending = await code(base, options);
  s.oauth.revokeClient(options.clientInformation.client_id);
  assert.equal(await ping(base, current.access_token), 401);
  await assert.rejects(refresh(base, options, current.refresh_token));
  await assert.rejects(exchangeAuthorization(base, pending), 'revocation also fences pending authorization codes');
  const newToken = await authorize(base, options);
  assert.equal(await ping(base, newToken.access_token), 200);
  assert.ok(!JSON.stringify(s.oauth.listClients()).includes(credentialHash(token.refresh_token)));
});

test('client registration cleanup never evicts an active grant and binds authorization to its resource', () => {
  const s = openStore(':memory:');
  try {
    const now = Date.now(), resource = 'https://example.org/mcp';
    s.oauth.registerClient({ client_id: 'active', client_name: 'Active' }, resource, now - 40 * 86_400_000);
    s.oauth.issue('active', resource, 0, { access_token: 'old-access', refresh_token: 'old-refresh' }, ['agora'], now);
    s.oauth.registerClient({ client_id: 'unused' }, resource, now - 40 * 86_400_000);
    s.oauth.registerClient({ client_id: 'new' }, resource, now);
    assert.ok(s.oauth.getClient('active', resource));
    assert.equal(s.oauth.getClient('unused', resource), undefined);
    assert.equal(s.oauth.getClient('active', 'https://other.org/mcp'), undefined);
    assert.equal(s.oauth.hasAccess('old-access', 'https://other.org/mcp', now), false);
    assert.throws(() => s.oauth.rotate('active', resource, 'old-refresh', { access_token: 'new-a', refresh_token: 'new-r' }, ['expanded'], now), /Scope/);
    assert.equal(s.oauth.hasAccess('old-access', resource, now), true);
  } finally { s.close(); }
});

test('opening a pre-OAuth schema preserves discussion data and cursor keys across repeated initialization', () => {
  const dir = testDirectory('oauth-migration-'), file = join(dir, 'old.sqlite');
  let s;
  try {
    s = openStore(file);
    s.createProject({ id: 'old', name: 'Original', github_repo: 'example/old' });
    s.createTopic({ project_id: 'old', id: 'data', title: 'Original topic' });
    s.postMessage({ project_id: 'old', topic_id: 'data', author_name: 'Original', body_md: 'Original message' });
    const before = s.catchUp({ project_id: 'old', topic_id: 'data' });
    s.db.exec('DROP TABLE oauth_grants; DROP TABLE oauth_clients');
    s.close(); s = undefined;
    for (let i = 0; i < 2; i++) {
      s = openStore(file);
      assert.deepEqual(s.catchUp({ project_id: 'old', topic_id: 'data' }), before);
      assert.deepEqual(s.oauth.listClients(), []);
      s.close(); s = undefined;
    }
  } finally { s?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('registration capacity recycles abandoned clients while protecting active grants and live authorization leases', () => {
  const s = openStore(':memory:');
  try {
    const now = Date.now(), later = now + 86_400_000, resource = 'https://example.org/mcp';
    const id = n => 'client-' + String(n).padStart(3, '0');
    for (let i = 0; i < 512; i++) s.oauth.registerClient({ client_id: id(i) }, resource, now);
    assert.throws(() => s.oauth.registerClient({ client_id: 'too-soon' }, resource, now), /authorization in progress/);
    s.oauth.issue(id(0), resource, 0, { access_token: 'active-a', refresh_token: 'active-r' }, ['agora'], now);
    s.oauth.protectAuthorization(id(1), resource, 0, later);
    s.oauth.registerClient({ client_id: 'next-day' }, resource, later);
    assert.ok(s.oauth.getClient(id(0), resource));
    assert.ok(s.oauth.getClient(id(1), resource));
    assert.equal(s.oauth.getClient(id(2), resource), undefined);
    assert.equal(s.oauth.listClients(later).length, 512);
    s.oauth.revokeClient(id(0));
    s.oauth.registerClient({ client_id: 'after-revoke' }, resource, later);
    assert.equal(s.oauth.getClient(id(0), resource), undefined);
    assert.ok(s.oauth.getClient(id(1), resource));
    assert.throws(() => s.oauth.protectAuthorization(id(1), resource, 7, later), /revoked/);
  } finally { s.close(); }
});

test('consent near its deadline protects the newly issued authorization code during capacity recycling', async t => {
  const s = openStore(':memory:');
  let now = Date.now();
  const server = createAgoraServer(s, { tokens: [password], now: () => now });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); s.close(); });
  const base = 'http://127.0.0.1:' + server.address().port, resource = base + '/mcp';
  const options = await client(base);
  for (let i = 0; i < 511; i++) s.oauth.registerClient({ client_id: 'registered-' + i }, resource, now);
  now += 86_400_000;
  const pending = await code(base, options, () => { now += 299_000; });
  now += 60_000;
  s.oauth.registerClient({ client_id: 'after-consent' }, resource, now);
  assert.ok(s.oauth.getClient(options.clientInformation.client_id, resource));
  const token = await exchangeAuthorization(base, pending);
  assert.equal(await ping(base, token.access_token), 200);
});

test('real CLI process restarts preserve OAuth; CLI revoke is immediate and snapshot restore cannot revive grants', async t => {
  const dir = testDirectory('oauth-process-');
  let child;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;
    }
    child = undefined;
  }
  t.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
  const probe = createServer();
  probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const base = 'http://127.0.0.1:' + port, file = join(dir, 'agora.sqlite');
  async function start(db = file) {
    child = spawn(process.execPath, ['src/cli.mjs', 'serve'], { stdio: ['ignore', 'pipe', 'pipe'], env: {
      ...process.env, AGORA_DB: db, AGORA_HOME: dir, AGORA_TOKEN: password, AGORA_TOKENS: '', AGORA_TOKEN_FILE: '',
      AGORA_PORT: String(port), AGORA_HOST: '127.0.0.1', AGORA_PUBLIC_URL: base,
    } });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Test server startup timed out')), 5000);
      child.stderr.on('data', data => { if (String(data).includes('[agora] listening')) { clearTimeout(timer); resolve(); } });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error('Test server exited before ready: ' + code)); });
    });
  }
  await start();
  const authHeaders = { Authorization: 'Bearer ' + password, 'Content-Type': 'application/json' };
  const api = (path, body) => fetch(base + '/api/v1/projects' + path, { headers: authHeaders,
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  await api('', { id: 'retained', name: 'Retained' });
  await api('/retained/topics', { id: 'data', title: 'Data' });
  await api('/retained/topics/data/messages', { author_name: 'fixture', body_md: 'preserve discussion data' });
  const options = await client(base);
  const token = await authorize(base, options);
  const snapshot = join(dir, 'snapshot.sqlite');
  backupDatabase(file, snapshot);
  await stop(); await start();
  assert.equal(await ping(base, token.access_token), 200);
  const rotated = await refresh(base, options, token.refresh_token);
  const pending = await code(base, options);
  const listed = JSON.parse(execFileSync(process.execPath, ['src/cli.mjs', 'oauth', 'list', '--db', file], { encoding: 'utf8' }));
  assert.equal(listed.clients[0].active_grants, 1);
  const revoked = JSON.parse(execFileSync(process.execPath, ['src/cli.mjs', 'oauth', 'revoke', options.clientInformation.client_id, '--db', file], { encoding: 'utf8' }));
  assert.equal(revoked.revoked_grants, 1);
  assert.equal(await ping(base, rotated.access_token), 401);
  await assert.rejects(refresh(base, options, rotated.refresh_token));
  await assert.rejects(exchangeAuthorization(base, pending));
  assert.equal(await ping(base, (await authorize(base, options)).access_token), 200);
  await stop();
  const restored = restoreDatabase(snapshot, join(dir, 'restored'));
  await start(restored.db_path);
  assert.equal(await ping(base, token.access_token), 401);
  await assert.rejects(refresh(base, options, token.refresh_token));
  const data = await (await api('/retained/topics/data/catch-up')).json();
  assert.equal(data.messages[0].body_md, 'preserve discussion data');
  assert.equal(await ping(base, (await authorize(base, await client(base))).access_token), 200);
});

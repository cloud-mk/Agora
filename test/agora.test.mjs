import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { backupDatabase, restoreDatabase, verifyDatabase } from '../src/backup.mjs';
import { createAgoraServer } from '../src/http.mjs';
import { INITIALIZE_INSTRUCTIONS, PROTOCOL_NOTICE } from '../src/protocol.mjs';
import { openStore } from '../src/store.mjs';

let workDir;
let dbPath;
let store;
let server;
let baseUrl;
const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);
const TOKEN_ROTATED = 'c'.repeat(64);

function pkcePair(verifier = 'verifier-example-1234567890-abcdefghijklmnopqrstuvwxyz') {
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  return { verifier, challenge };
}

async function mcpCall(method, params, id = 1, token = TOKEN_A) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { status: res.status, json: res.status === 202 ? null : await res.json() };
}

before(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'agora-test-'));
  dbPath = join(workDir, 'data', 'agora.sqlite');
  store = openStore(dbPath);
  server = createAgoraServer(store, { tokens: [TOKEN_A, TOKEN_B] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (store) store.close();
  if (workDir && existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
});

test('public onboarding, URL-token block, auth, token rotation, and DELETE boundary', async () => {
  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: 'agora' });

  // Public landing HTML & llms.txt expose no private data
  const landing = await fetch(`${baseUrl}/`);
  assert.equal(landing.status, 200);
  const landingHtml = await landing.text();
  assert.ok(landingHtml.includes('/mcp'));
  assert.ok(landingHtml.includes('不代表'));

  const llms = await fetch(`${baseUrl}/llms.txt`);
  assert.equal(llms.status, 200);
  const llmsText = await llms.text();
  assert.ok(llmsText.includes('Streamable HTTP'));
  assert.ok(!llmsText.includes(TOKEN_A));

  // Unauthenticated access returns 401 with RFC 9728 WWW-Authenticate header
  const unauth = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(unauth.status, 401);
  const wwwAuth = unauth.headers.get('www-authenticate') || '';
  assert.ok(wwwAuth.includes('resource_metadata='));
  assert.ok(wwwAuth.includes('/.well-known/oauth-protected-resource'));

  // Secret in query string rejected
  const urlToken = await fetch(`${baseUrl}/api/v1/projects?token=${TOKEN_A}`);
  assert.equal(urlToken.status, 400);

  // Rotation token works
  const authB = await fetch(`${baseUrl}/api/v1/projects`, {
    headers: { Authorization: `Bearer ${TOKEN_B}` },
  });
  assert.equal(authB.status, 200);

  // HTTP DELETE blocked on REST API
  const delApi = await fetch(`${baseUrl}/api/v1/projects/alpha`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TOKEN_A}` },
  });
  assert.equal(delApi.status, 405);

  const getMcp = await fetch(`${baseUrl}/mcp`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${TOKEN_A}` },
  });
  assert.equal(getMcp.status, 405);

  const delMcp = await fetch(`${baseUrl}/mcp`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TOKEN_A}` },
  });
  assert.equal(delMcp.status, 204);

  const notif = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN_A}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notif.status, 202);
});

test('OAuth 2.1 DCR + CIMD + PKCE S256 + refresh + key-rotation revocation', async () => {
  // Discovery metadata
  const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
  assert.equal(prmRes.status, 200);
  const prm = await prmRes.json();
  assert.equal(prm.resource, `${baseUrl}/mcp`);

  const asmRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
  assert.equal(asmRes.status, 200);
  const asm = await asmRes.json();
  assert.equal(asm.client_id_metadata_document_supported, true);
  assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);

  // DCR registration rejects non-loopback http:// redirect URI
  const badReg = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Bad', redirect_uris: ['http://evil.example/cb'] }),
  });
  assert.equal(badReg.status, 400);

  // Valid DCR registration (Codex loopback + ChatGPT HTTPS style)
  const redirectUri = 'http://127.0.0.1:49999/callback';
  const regRes = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Codex Test Client', redirect_uris: [redirectUri] }),
  });
  assert.equal(regRes.status, 201);
  const reg = await regRes.json();
  assert.ok(reg.client_id.startsWith('ag_cid_'));

  const { verifier, challenge } = pkcePair();
  const authUrl = new URL(`${baseUrl}/oauth/authorize`);
  authUrl.searchParams.set('client_id', reg.client_id);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', 'xyz-state');

  const getAuth = await fetch(authUrl.href);
  assert.equal(getAuth.status, 200);
  const authHtml = await getAuth.text();
  assert.ok(authHtml.includes('Codex Test Client'));

  // Wrong access key fails cleanly
  const badSubmit = await fetch(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz-state',
      access_key: 'wrong-key',
    }),
  });
  assert.equal(badSubmit.status, 401);

  // Correct key redirects with authorization code
  const okSubmit = await fetch(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz-state',
      access_key: TOKEN_A,
    }),
  });
  assert.equal(okSubmit.status, 303);
  const location = new URL(okSubmit.headers.get('location'));
  assert.equal(location.searchParams.get('state'), 'xyz-state');
  const code = location.searchParams.get('code');
  assert.ok(code);

  // Wrong PKCE verifier rejected
  const badTok = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      code_verifier: 'wrong-verifier-00000000000000000000000000000',
    }),
  });
  assert.equal(badTok.status, 400);

  // Valid PKCE exchange issues access_token + refresh_token
  const tokRes = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  assert.equal(tokRes.status, 200);
  const tokens = await tokRes.json();
  assert.ok(tokens.access_token.startsWith('ag_at_'));
  assert.ok(tokens.refresh_token.startsWith('ag_rt_'));

  // Code replay rejected
  const replay = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: reg.client_id,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  assert.equal(replay.status, 400);

  // Access token works on /mcp
  const enterViaOAuth = await mcpCall('tools/call', { name: 'agora_enter', arguments: {} }, 20, tokens.access_token);
  assert.equal(enterViaOAuth.status, 200);
  assert.equal(enterViaOAuth.json.result.isError, undefined);

  // Refresh token works
  const refRes = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: reg.client_id,
    }),
  });
  assert.equal(refRes.status, 200);
  const refreshed = await refRes.json();
  assert.ok(refreshed.access_token.startsWith('ag_at_'));

  // CIMD flow for Google Antigravity
  const cimdSubmit = await fetch(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: 'https://antigravity.google/oauth/client-metadata.json',
      redirect_uri: 'https://antigravity.google/oauth-callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      access_key: TOKEN_A,
    }),
  });
  assert.equal(cimdSubmit.status, 303);
  assert.ok(cimdSubmit.headers.get('location').startsWith('https://antigravity.google/oauth-callback?code='));

  // Rotating AGORA_TOKEN immediately invalidates previously minted OAuth tokens
  const rotatedServer = createAgoraServer(store, { tokens: [TOKEN_ROTATED] });
  await new Promise((resolve) => rotatedServer.listen(0, '127.0.0.1', resolve));
  const rotatedPort = rotatedServer.address().port;
  try {
    const oldTokenCheck = await fetch(`http://127.0.0.1:${rotatedPort}/api/v1/projects`, {
      headers: { Authorization: `Bearer ${refreshed.access_token}` },
    });
    assert.equal(oldTokenCheck.status, 401);
  } finally {
    await new Promise((resolve) => rotatedServer.close(resolve));
  }
});

test('MCP initialize, version negotiation, batch JSON-RPC, resources, and tool list', async () => {
  const initSupported = await mcpCall('initialize', { protocolVersion: '2025-06-18' }, 10);
  assert.equal(initSupported.status, 200);
  assert.equal(initSupported.json.result.protocolVersion, '2025-06-18');
  assert.equal(initSupported.json.result.instructions, INITIALIZE_INSTRUCTIONS);
  assert.ok(INITIALIZE_INSTRUCTIONS.length < 600, 'instructions should stay compact');

  const initUnsupported = await mcpCall('initialize', { protocolVersion: '2099-99-99' }, 12);
  assert.equal(initUnsupported.status, 200);
  assert.equal(initUnsupported.json.result.protocolVersion, '2025-11-25');

  const list = await mcpCall('tools/list', {}, 11);
  assert.equal(list.status, 200);
  const names = list.json.result.tools.map((t) => t.name);
  assert.ok(names.includes('agora_enter'));
  assert.ok(names.includes('agora_catch_up'));
  assert.ok(names.includes('agora_record_checkpoint'));

  // Batch JSON-RPC support
  const batchRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN_A}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify([
      { jsonrpc: '2.0', id: 101, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 102, method: 'resources/list' },
    ]),
  });
  assert.equal(batchRes.status, 200);
  const batch = await batchRes.json();
  assert.equal(batch.length, 2);
  assert.equal(batch[1].result.resources[0].uri, 'agora://guide/full');

  // Read full guide resource on demand
  const readGuide = await mcpCall('resources/read', { uri: 'agora://guide/full' }, 13);
  assert.equal(readGuide.status, 200);
  assert.ok(readGuide.json.result.contents[0].text.includes('Three-Space Model'));
});

test('multi-project isolation, greenfield flow, private-vs-post, archived filter, and idempotency', async () => {
  const p1 = await mcpCall('tools/call', {
    name: 'agora_create_project',
    arguments: { id: 'alpha', name: 'Alpha', description: 'LONG BACKGROUND TEXT SHOULD NOT APPEAR IN ENTER' },
  });
  assert.equal(p1.json.result.isError, undefined);

  const p2 = await mcpCall('tools/call', {
    name: 'agora_create_project',
    arguments: { id: 'beta', name: 'Beta', github_repo: 'owner/beta' },
  });
  assert.equal(p2.json.result.isError, undefined);

  const pArch = await mcpCall('tools/call', {
    name: 'agora_create_project',
    arguments: { id: 'oldproj', name: 'Old Project' },
  });
  assert.equal(pArch.json.result.isError, undefined);
  await mcpCall('tools/call', {
    name: 'agora_update_meta',
    arguments: { project_id: 'oldproj', status: 'archived' },
  });

  // agora_enter omits full description, hides archived by default, omits full_guide_md unless asked
  const enter = await mcpCall('tools/call', { name: 'agora_enter', arguments: {} });
  const enterData = enter.json.result.structuredContent;
  assert.equal(enterData.protocol_notice, PROTOCOL_NOTICE);
  assert.equal(enterData.full_guide_md, undefined);
  const alphaSummary = enterData.projects.find((p) => p.id === 'alpha');
  assert.equal(alphaSummary.description, undefined);
  assert.equal(enterData.projects.find((p) => p.id === 'oldproj'), undefined);

  const enterFull = await mcpCall('tools/call', {
    name: 'agora_enter',
    arguments: { include_archived: true, include_full_guide: true },
  });
  assert.ok(enterFull.json.result.structuredContent.projects.some((p) => p.id === 'oldproj'));
  assert.ok(enterFull.json.result.structuredContent.full_guide_md.includes('Agora Meeting Room Guide'));

  // Same topic slug allowed in two different projects
  await mcpCall('tools/call', {
    name: 'agora_create_topic',
    arguments: { project_id: 'alpha', id: 'v1', title: 'Alpha V1' },
  });
  await mcpCall('tools/call', {
    name: 'agora_create_topic',
    arguments: {
      project_id: 'beta',
      id: 'v1',
      title: 'Beta V1',
      github_issue_url: 'https://github.com/owner/beta/issues/42',
    },
  });

  // Lossless Markdown + idempotency key
  const md = '# 标题 Title\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```js\nconst x = 1;\r\n```\n';
  const post1 = await mcpCall('tools/call', {
    name: 'agora_post',
    arguments: {
      project_id: 'alpha',
      topic_id: 'v1',
      author_name: 'Advisor-A',
      body_md: md,
      client_hint: 'Codex',
      idempotency_key: 'k-1',
    },
  });
  const msg1 = post1.json.result.structuredContent.message;
  assert.equal(post1.json.result.structuredContent.deduplicated, false);
  assert.equal(msg1.body_md, undefined, 'write receipt must omit body_md');
  assert.equal(msg1.body_bytes, Buffer.byteLength(md, 'utf8'));
  assert.ok(post1.json.result.structuredContent.next_step.includes('stop'));

  // Advisor B reads A's proposal without causing any side-effect posts
  const bRead = await mcpCall('tools/call', {
    name: 'agora_catch_up',
    arguments: { project_id: 'alpha', topic_id: 'v1' },
  });
  assert.equal(bRead.json.result.structuredContent.messages.length, 1);
  assert.equal(bRead.json.result.structuredContent.cursor_after_id, msg1.id);

  // Full lossless body retrieved via agora_read_message
  const read1 = await mcpCall('tools/call', {
    name: 'agora_read_message',
    arguments: { project_id: 'alpha', topic_id: 'v1', message_ids: [msg1.id] },
  });
  assert.equal(read1.json.result.structuredContent.messages[0].body_md, md);

  // Idempotent retry returns same ID
  const post1Dup = await mcpCall('tools/call', {
    name: 'agora_post',
    arguments: {
      project_id: 'alpha',
      topic_id: 'v1',
      author_name: 'Advisor-A',
      body_md: md,
      idempotency_key: 'k-1',
    },
  });
  assert.equal(post1Dup.json.result.structuredContent.deduplicated, true);
  assert.equal(post1Dup.json.result.structuredContent.message.id, msg1.id);

  // Cross-project reply_to rejected
  const badReply = await mcpCall('tools/call', {
    name: 'agora_post',
    arguments: {
      project_id: 'beta',
      topic_id: 'v1',
      author_name: 'Advisor-B',
      body_md: 'Cross reply',
      reply_to_ids: [msg1.id],
    },
  });
  assert.equal(badReply.json.result.isError, true);

  // Incremental cursor catch-up omits static summary/description by default
  const post2 = await mcpCall('tools/call', {
    name: 'agora_post',
    arguments: {
      project_id: 'alpha',
      topic_id: 'v1',
      author_name: 'Advisor-B',
      body_md: 'Review referencing #1',
      reply_to_ids: [msg1.id],
      client_hint: 'Antigravity',
    },
  });
  const msg2 = post2.json.result.structuredContent.message;
  const incremental = await mcpCall('tools/call', {
    name: 'agora_catch_up',
    arguments: { project_id: 'alpha', topic_id: 'v1', after_message_id: msg1.id },
  });
  const incData = incremental.json.result.structuredContent;
  assert.equal(incData.project.description, undefined);
  assert.equal(incData.latest_checkpoint, null);
  assert.deepEqual(incData.messages.map((m) => m.id), [msg2.id]);
  assert.equal(incData.cursor_after_id, msg2.id);

  // Export single matches verbatim
  const exp = await fetch(
    `${baseUrl}/api/v1/projects/alpha/topics/v1/export.md?mode=single&message_id=${msg1.id}`,
    { headers: { Authorization: `Bearer ${TOKEN_A}` } },
  );
  assert.equal(exp.status, 200);
  const expText = await exp.text();
  assert.ok(expText.includes(md));
});

test('checkpoints, URL normalization, idempotent retry, >= correction, and budget paging', async () => {
  const m1 = store.postMessage({
    project_id: 'beta',
    topic_id: 'v1',
    author_name: 'A',
    body_md: 'Message 1 ' + 'x'.repeat(500),
  }).message;
  const m2 = store.postMessage({
    project_id: 'beta',
    topic_id: 'v1',
    author_name: 'B',
    body_md: 'Message 2',
  }).message;
  const m3 = store.postMessage({
    project_id: 'beta',
    topic_id: 'v1',
    author_name: 'A',
    body_md: 'Message 3',
  }).message;

  // Bare GitHub URL, wrong repo, wrong issue, and path traversal rejected
  assert.throws(() =>
    store.recordCheckpoint({
      project_id: 'beta',
      topic_id: 'v1',
      covered_through_message_id: m2.id,
      github_url: 'https://github.com/',
      summary_md: 'Summary',
      recorded_by: 'A',
    }),
  );

  assert.throws(
    () =>
      store.recordCheckpoint({
        project_id: 'beta',
        topic_id: 'v1',
        covered_through_message_id: m2.id,
        github_url: 'https://github.com/other/repo/issues/42',
        summary_md: 'Summary',
        recorded_by: 'A',
      }),
    /GITHUB_URL_MISMATCH|bound repository/,
  );

  assert.throws(
    () =>
      store.recordCheckpoint({
        project_id: 'beta',
        topic_id: 'v1',
        covered_through_message_id: m2.id,
        github_url: 'https://github.com/owner/beta/issues/42/../../99',
        summary_md: 'Summary',
        recorded_by: 'A',
      }),
    /GITHUB_URL_MISMATCH|bound topic issue/,
  );

  // Valid checkpoint at m2 (compact receipt omits summary_md)
  const cp1 = store.recordCheckpoint({
    project_id: 'beta',
    topic_id: 'v1',
    covered_through_message_id: m2.id,
    github_url: 'https://github.com/owner/beta/issues/42#issuecomment-100',
    summary_md: 'Cumulative summary v1',
    recorded_by: 'A',
    idempotency_key: 'cp-1',
  });
  assert.equal(cp1.deduplicated, false);
  assert.equal(cp1.covered_through_message_id, m2.id);
  assert.equal(cp1.summary_md, undefined, 'checkpoint receipt must omit summary_md');
  assert.equal(cp1.summary_bytes, Buffer.byteLength('Cumulative summary v1', 'utf8'));

  // Retry via idempotency_key deduplicates
  const cp1KeyDup = store.recordCheckpoint({
    project_id: 'beta',
    topic_id: 'v1',
    covered_through_message_id: m2.id,
    github_url: 'https://github.com/owner/beta/issues/42#issuecomment-100',
    summary_md: 'Cumulative summary v1',
    recorded_by: 'A',
    idempotency_key: 'cp-1',
  });
  assert.equal(cp1KeyDup.deduplicated, true);
  assert.equal(cp1KeyDup.id, cp1.id);

  // Retry without idempotency_key but identical content deduplicates against latest checkpoint
  const cp1NaturalDup = store.recordCheckpoint({
    project_id: 'beta',
    topic_id: 'v1',
    covered_through_message_id: m2.id,
    github_url: 'https://github.com/owner/beta/issues/42#issuecomment-100',
    summary_md: 'Cumulative summary v1',
    recorded_by: 'A',
  });
  assert.equal(cp1NaturalDup.deduplicated, true);
  assert.equal(cp1NaturalDup.id, cp1.id);

  // Correction checkpoint at same ID (>= allowed when summary differs)
  const cp2 = store.recordCheckpoint({
    project_id: 'beta',
    topic_id: 'v1',
    covered_through_message_id: m2.id,
    github_url: 'https://github.com/owner/beta/issues/42#issuecomment-101',
    summary_md: 'S'.repeat(1600),
    recorded_by: 'A',
  });
  assert.equal(cp2.deduplicated, false);
  assert.ok(cp2.id > cp1.id);

  // Regression (<) rejected
  assert.throws(
    () =>
      store.recordCheckpoint({
        project_id: 'beta',
        topic_id: 'v1',
        covered_through_message_id: m1.id,
        github_url: 'https://github.com/owner/beta/issues/42#issuecomment-102',
        summary_md: 'Old',
        recorded_by: 'A',
      }),
    /cannot be less than current checkpoint/,
  );

  // Oversized summary never silently truncated
  const over = store.catchUp({
    project_id: 'beta',
    topic_id: 'v1',
    byte_budget: 1024,
  });
  assert.equal(over.summary_exceeds_budget, true);
  assert.equal(over.latest_checkpoint.summary_md.length, 1600);
  assert.equal(over.messages.length, 0);
  assert.equal(over.has_more, true);
  assert.equal(over.next_after_id, m2.id);

  // Follow-up with cursor defaults include_summary=false automatically
  const follow = store.catchUp({
    project_id: 'beta',
    topic_id: 'v1',
    after_message_id: over.next_after_id,
  });
  assert.equal(follow.latest_checkpoint, null);
  assert.deepEqual(follow.messages.map((m) => m.id), [m3.id]);
});

test('legacy V1 database migrates cleanly on open without data loss', () => {
  const legacyPath = join(workDir, 'legacy.sqlite');
  const raw = new DatabaseSync(legacyPath);
  raw.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      github_repo TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE topics (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      context TEXT NOT NULL DEFAULT '',
      github_issue_url TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      topic_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      client_hint TEXT NOT NULL DEFAULT '',
      reply_to_ids TEXT NOT NULL DEFAULT '[]',
      body_md TEXT NOT NULL,
      idempotency_key TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (project_id, topic_id) REFERENCES topics(project_id, id) ON DELETE CASCADE
    );
    CREATE TABLE checkpoints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      topic_id TEXT NOT NULL,
      covered_through_message_id INTEGER NOT NULL,
      github_url TEXT NOT NULL,
      summary_md TEXT NOT NULL,
      recorded_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (project_id, topic_id) REFERENCES topics(project_id, id) ON DELETE CASCADE
    );
    INSERT INTO projects VALUES ('leg', 'Legacy', '', NULL, 'active', 1, 1);
    INSERT INTO topics VALUES ('leg', 't1', 'Topic', '', NULL, 'open', 1, 1);
    INSERT INTO messages (project_id, topic_id, author_name, body_md, created_at) VALUES ('leg', 't1', 'A', 'hello', 1);
    INSERT INTO checkpoints (project_id, topic_id, covered_through_message_id, github_url, summary_md, recorded_by, created_at)
      VALUES ('leg', 't1', 1, 'https://github.com/u/r/issues/1', 'sum', 'A', 2);
  `);
  raw.close();

  const migrated = openStore(legacyPath);
  try {
    const cp = migrated.getLatestCheckpoint('leg', 't1');
    assert.equal(cp.summary_md, 'sum');
    const retry = migrated.recordCheckpoint({
      project_id: 'leg',
      topic_id: 't1',
      covered_through_message_id: 1,
      github_url: 'https://github.com/u/r/issues/1',
      summary_md: 'sum',
      recorded_by: 'A',
    });
    assert.equal(retry.deduplicated, true);
  } finally {
    migrated.close();
  }
});

test('stdio bridge outputs only valid JSON-RPC on stdout', async () => {
  const bridge = spawn(process.execPath, ['src/agora-bridge.mjs', baseUrl], {
    env: { ...process.env, AGORA_TOKEN: TOKEN_A },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  bridge.stdout.setEncoding('utf8');
  bridge.stdout.on('data', (chunk) => {
    stdout += chunk;
  });

  bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
  bridge.stdin.write(
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agora_enter', arguments: {} } }) + '\n',
  );
  bridge.stdin.end();

  await new Promise((resolve) => bridge.on('close', resolve));
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 2);
  const parsed = lines.map((l) => JSON.parse(l));
  assert.equal(parsed[0].id, 1);
  assert.equal(parsed[1].id, 2);
  assert.ok(Array.isArray(parsed[1].result.structuredContent.projects));
});

test('backup, verify, and restore round-trip with integrity checks', () => {
  const backupFile = join(workDir, 'backup', 'agora.sqlite');
  const res = backupDatabase(dbPath, backupFile);
  assert.equal(existsSync(res.backup_path), true);

  const report = verifyDatabase(backupFile);
  assert.equal(report.ok, true);
  assert.equal(report.journal_mode, 'delete');
  assert.equal(report.foreign_key_issues, 0);
  assert.ok(report.counts.projects >= 2);

  // Failed backup does not clobber existing backup
  const beforeBytes = readFileSync(backupFile);
  assert.throws(() => backupDatabase(join(workDir, 'missing.sqlite'), backupFile));
  assert.deepEqual(readFileSync(backupFile), beforeBytes);

  // Restore refuses existing directory
  const existingDir = join(workDir, 'existing-dir');
  mkdirSync(existingDir, { recursive: true });
  assert.throws(() => restoreDatabase(backupFile, existingDir), /already exists/);

  // Restore to new directory preserves all data
  const restoredDir = join(workDir, 'restored');
  const restored = restoreDatabase(backupFile, restoredDir);
  const restoredVerify = verifyDatabase(restored.db_path);
  assert.equal(restoredVerify.ok, true);
  assert.equal(restoredVerify.counts.projects, report.counts.projects);
});

test('exportMarkdown full exports all >200 messages without silent truncation', async () => {
  store.createProject({ id: 'bulk', name: 'Bulk' });
  store.createTopic({ project_id: 'bulk', id: 't1', title: 'Many messages' });
  for (let i = 1; i <= 205; i++) {
    store.postMessage({
      project_id: 'bulk',
      topic_id: 't1',
      author_name: 'A',
      body_md: `msg-${i}`,
    });
  }

  const full = store.exportMarkdown({ project_id: 'bulk', topic_id: 't1', mode: 'full' });
  assert.equal(full.message_count, 205);
  assert.equal(full.has_more, false);
  assert.equal(full.next_after_id, null);
  assert.ok(full.markdown.includes('msg-205'));

  const limitedRes = await fetch(
    `${baseUrl}/api/v1/projects/bulk/topics/t1/export.md?mode=full&limit=50`,
    { headers: { Authorization: `Bearer ${TOKEN_A}` } },
  );
  assert.equal(limitedRes.status, 200);
  assert.equal(limitedRes.headers.get('x-agora-has-more'), 'true');
  assert.ok(Number(limitedRes.headers.get('x-agora-next-after-id')) > 0);
});

import assert from 'node:assert/strict';
import { Readable, PassThrough } from 'node:stream';
import { bridge } from '../src/agora-bridge.mjs';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testDirectory } from './helpers/temp.mjs';
import { beforeEach, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { backupDatabase, restoreDatabase } from '../src/backup.mjs';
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
  const json = res.status === 202 ? null : await res.json();
  const data = method === 'tools/call' && json?.result && !json.result.isError
    ? JSON.parse(json.result.content[0].text) : null;
  return { status: res.status, json, data };
}

beforeEach(async t => {
  const fixtureDir = testDirectory('agora-test-');
  const fixtureDb = join(fixtureDir, 'data', 'agora.sqlite');
  const fixtureStore = openStore(fixtureDb);
  const fixtureServer = createAgoraServer(fixtureStore, { tokens: [TOKEN_A, TOKEN_B] });
  // Capture each fixture in its own test context. Nested tests can replace the
  // convenience globals, but must never replace their parent's cleanup target.
  t.after(async () => {
    await new Promise(resolve => fixtureServer.close(resolve));
    fixtureStore.close();
    if (existsSync(fixtureDir)) rmSync(fixtureDir, { recursive: true, force: true });
  });
  workDir = fixtureDir;
  dbPath = fixtureDb;
  store = fixtureStore;
  server = fixtureServer;
  await new Promise(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
  const addr = fixtureServer.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test('auth, healthz, token rotation, and HTTP DELETE block', async () => {
  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: 'agora' });

  const unauth = await fetch(`${baseUrl}/api/v1/projects`);
  assert.equal(unauth.status, 401);

  const authB = await fetch(`${baseUrl}/api/v1/projects`, {
    headers: { Authorization: `Bearer ${TOKEN_B}` },
  });
  assert.equal(authB.status, 200);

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
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notif.status, 202);
});

test('MCP initialize, version negotiation, concise instructions, and tool list', async () => {
  const initSupported = await mcpCall('initialize', { capabilities: {}, clientInfo: { name: 'test', version: '1' }, protocolVersion: '2025-06-18' }, 10);
  assert.equal(initSupported.status, 200);
  assert.equal(initSupported.json.result.protocolVersion, '2025-06-18');
  assert.equal(initSupported.json.result.instructions, INITIALIZE_INSTRUCTIONS);
  assert.ok(INITIALIZE_INSTRUCTIONS.length < 450, 'instructions should stay ultra-concise');

  const initUnsupported = await mcpCall('initialize', { capabilities: {}, clientInfo: { name: 'test', version: '1' }, protocolVersion: '2099-99-99' }, 12);
  assert.equal(initUnsupported.status, 200);
  assert.equal(initUnsupported.json.result.protocolVersion, '2025-11-25');

  const list = await mcpCall('tools/list', {}, 11);
  assert.equal(list.status, 200);
  const names = list.json.result.tools.map((t) => t.name);
  assert.ok(names.includes('agora_enter'));
  assert.ok(names.includes('agora_catch_up'));
  assert.ok(names.includes('agora_record_checkpoint'));
});

test('multi-project composite PK isolation, greenfield flow, and idempotency', async () => {
  // Greenfield project with no github_repo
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

  // Same topic slug allowed in two different projects
  const t1 = await mcpCall('tools/call', {
    name: 'agora_create_topic',
    arguments: { project_id: 'alpha', id: 'v1', title: 'Alpha V1' },
  });
  const t2 = await mcpCall('tools/call', {
    name: 'agora_create_topic',
    arguments: {
      project_id: 'beta',
      id: 'v1',
      title: 'Beta V1',
      github_issue_url: 'https://github.com/owner/beta/issues/42',
    },
  });
  assert.equal(t1.json.result.isError, undefined);
  assert.equal(t2.json.result.isError, undefined);

  // agora_enter omits full description
  const enter = await mcpCall('tools/call', { name: 'agora_enter', arguments: {} });
  const enterData = enter.data;
  assert.equal(enterData.protocol_notice, PROTOCOL_NOTICE);
  const alphaSummary = enterData.projects.find((p) => p.id === 'alpha');
  assert.equal(alphaSummary.description, undefined);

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
  const msg1 = post1.data.message;
  assert.equal(post1.data.deduplicated, false);
  assert.equal(msg1.body_md, undefined, 'write receipt must omit body_md');
  assert.equal(msg1.body_bytes, Buffer.byteLength(md, 'utf8'));

  // Full lossless body retrieved via agora_read_message
  const read1 = await mcpCall('tools/call', {
    name: 'agora_read_message',
    arguments: { project_id: 'alpha', topic_id: 'v1', message_ids: [msg1.id] },
  });
  assert.equal(read1.data.messages[0].body_md, md);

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
  assert.equal(post1Dup.data.deduplicated, true);
  assert.equal(post1Dup.data.message.id, msg1.id);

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

  // Export single & full markdown matches verbatim
  const exp = await fetch(`${baseUrl}/api/v1/projects/alpha/topics/v1/export.md?mode=single&message_id=${msg1.id}`, {
    headers: { Authorization: `Bearer ${TOKEN_A}` },
  });
  assert.equal(exp.status, 200);
  const expText = await exp.text();
  assert.ok(expText.includes(md));
});

test('checkpoints, URL validation, >= correction, never-truncate summary, compact & paging', async () => {
  store.configureArchive({ github_repo: 'owner/beta' });
  store.createProject({ id: 'beta', name: 'Beta', github_repo: 'owner/beta' });
  store.createTopic({ project_id: 'beta', id: 'v1', title: 'Beta', github_issue_url: 'https://github.com/owner/beta/issues/42' });
  store.updateTopic('beta', 'v1', { archive_issue_url: 'https://github.com/owner/beta/issues/42' });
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

  // Wrong repo/issue rejected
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
    { code: 'GITHUB_URL_MISMATCH' },
  );

  assert.throws(
    () =>
      store.recordCheckpoint({
        project_id: 'beta',
        topic_id: 'v1',
        covered_through_message_id: m2.id,
        github_url: 'https://github.com/owner/beta/issues/99',
        summary_md: 'Summary',
        recorded_by: 'A',
      }),
    { code: 'GITHUB_URL_MISMATCH' },
  );

  // Path traversal attempt must be rejected via URL normalization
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
    { code: 'GITHUB_URL_MISMATCH' },
  );

  // Valid checkpoint at m2 (compact receipt omits summary_md)
  const cp1 = store.recordCheckpoint({
    project_id: 'beta',
    topic_id: 'v1',
    covered_through_message_id: m2.id,
    coverage: store.catchUp({ project_id: 'beta', topic_id: 'v1', limit: 2 }).coverage,
    github_url: 'https://github.com/owner/beta/issues/42#issuecomment-100',
    summary_md: 'Cumulative summary v1',
    recorded_by: 'A',
  });
  assert.equal(cp1.covered_through_message_id, m2.id);
  assert.equal(cp1.summary_md, undefined, 'checkpoint receipt must omit summary_md');
  assert.equal(cp1.summary_bytes, Buffer.byteLength('Cumulative summary v1', 'utf8'));

  // Correction checkpoint at same ID (>= allowed)
  const cp2 = store.recordCheckpoint({
    project_id: 'beta',
    topic_id: 'v1',
    covered_through_message_id: m2.id,
    coverage: cp1.coverage,
    github_url: 'https://github.com/owner/beta/issues/42#issuecomment-101',
    summary_md: 'S'.repeat(1600),
    recorded_by: 'A',
  });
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

  // Oversized summary never silently truncated; returns has_more so caller fetches with include_summary=false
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

  const follow = store.catchUp({
    project_id: 'beta',
    topic_id: 'v1',
    after_message_id: over.next_after_id,
    include_summary: false,
  });
  assert.equal(follow.latest_checkpoint, null);
  assert.deepEqual(
    follow.messages.map((m) => m.id),
    [m3.id],
  );

  // Compact preview flags truncated: true; full read returns untouched body
  const compact = store.catchUp({
    project_id: 'beta',
    topic_id: 'v1',
    after_message_id: 0,
    mode: 'compact',
    include_summary: false,
    limit: 1,
  });
  assert.equal(compact.messages[0].truncated, true);
  assert.equal(compact.has_more, true);

  const older = store.catchUp({
    project_id: 'beta',
    topic_id: 'v1',
    before_message_id: m3.id,
    include_summary: false,
    limit: 1,
  });
  assert.equal(older.messages[0].id, m2.id);
  assert.equal(older.has_older, true);
  assert.equal(older.next_before_id, m2.id);
});

test('stdio bridge outputs only valid JSON-RPC on stdout', async () => {
  const output = new PassThrough();
  const input = Readable.from([
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n',
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agora_enter', arguments: {} } }) + '\n',
  ]);
  await bridge(input, output, baseUrl, TOKEN_A);
  const stdout = output.read().toString();
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 2);
  const parsed = lines.map((l) => JSON.parse(l));
  assert.equal(parsed[0].id, 1);
  assert.equal(parsed[1].id, 2);
  assert.ok(Array.isArray(JSON.parse(parsed[1].result.content[0].text).projects));
});

test('backup and restore round-trip with integrity and safe overwrite', () => {
  for (const id of ['alpha', 'beta']) store.createProject({ id, name: id });
  const backupFile = join(workDir, 'backup', 'agora.sqlite');
  const res = backupDatabase(dbPath, backupFile);
  assert.equal(existsSync(res.backup_path), true);

  // Verify sealed backup is in DELETE journal mode
  const snapDb = new DatabaseSync(backupFile, { readOnly: true });
  assert.equal(snapDb.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  snapDb.close();

  // Failed backup (missing source) does not clobber existing backup
  const beforeBytes = readFileSync(backupFile);
  assert.throws(() => backupDatabase(join(workDir, 'missing.sqlite'), backupFile));
  assert.deepEqual(readFileSync(backupFile), beforeBytes);

  // Restore refuses existing directory
  const existingDir = join(workDir, 'existing-dir');
  mkdirSync(existingDir, { recursive: true });
  assert.throws(() => restoreDatabase(backupFile, existingDir), /already exists/);

  // Restore to new directory preserves all projects/messages
  const restoredDir = join(workDir, 'restored');
  const restored = restoreDatabase(backupFile, restoredDir);
  const restoredStore = openStore(restored.db_path);
  try {
    const projects = restoredStore.listProjects();
    assert.ok(projects.some((p) => p.id === 'alpha'));
    assert.ok(projects.some((p) => p.id === 'beta'));
  } finally {
    restoredStore.close();
  }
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

test('MCP and REST export every page without duplicate or missing messages', async () => {
  store.createProject({ id: 'paging', name: 'Paging' });
  for (const id of ['target', 'noise']) store.createTopic({ project_id: 'paging', id, title: id });
  const room = { project_id: 'paging', topic_id: 'target' };
  const expected = [];
  for (let i = 0; i < 137; i++) {
    expected.push(store.postMessage({ ...room, author_name: 'A', body_md: `原文 ${i} 🌿` }).message.id);
    if (i % 3 === 0) store.postMessage({ ...room, topic_id: 'noise', author_name: 'B', body_md: 'other topic' });
  }
  for (const transport of ['mcp', 'rest']) {
    const seen = [];
    let cursor;
    for (let page = 0; page < 10; page++) {
      const args = { ...room, mode: cursor === undefined ? 'full' : 'range', limit: 29,
        ...(cursor === undefined ? {} : { after_message_id: cursor }) };
      let result;
      if (transport === 'mcp') {
        const response = await mcpCall('tools/call', { name: 'agora_export_markdown', arguments: args });
        assert.equal(response.status, 200);
        assert.equal(response.json.result.content.length, 1);
        assert.equal(response.json.result.structuredContent, undefined);
        assert.ok(response.data, response.json.result.content[0].text);
        result = response.data;
      } else {
        const { project_id, topic_id, ...params } = args;
        const response = await fetch(`${baseUrl}/api/v1/projects/${project_id}/topics/${topic_id}/export.md?${new URLSearchParams(params)}`,
          { headers: { Authorization: `Bearer ${TOKEN_A}` } });
        assert.equal(response.status, 200);
        result = { markdown: await response.text(), has_more: response.headers.get('x-agora-has-more') === 'true',
          next_after_id: Number(response.headers.get('x-agora-next-after-id')) };
      }
      const ids = [...result.markdown.matchAll(/^## #(\d+) \|/gm)].map(m => Number(m[1]));
      seen.push(...ids);
      assert.ok(ids.length > 0);
      if (!result.has_more) break;
      assert.equal(result.next_after_id, ids.at(-1));
      assert.ok(cursor === undefined || result.next_after_id > cursor);
      cursor = result.next_after_id;
    }
    assert.deepEqual(seen, expected, transport);
  }
  assert.throws(() => store.exportMarkdown({ ...room, mode: 'full', after_message_id: expected[0] }), /range mode/);
});

test('repository conflict errors identify all bound topics without changing bindings', async () => {
  store.createProject({ id: 'bindings', name: 'Bindings', github_repo: 'example/orchard' });
  for (const [id, n] of [['water', 12], ['soil', 13]]) {
    store.createTopic({ project_id: 'bindings', id, title: id, github_issue_url: `https://github.com/example/orchard/issues/${n}` });
  }
  for (const github_repo of ['other/repo', null]) {
    const response = await fetch(`${baseUrl}/api/v1/projects/bindings`, { method: 'PATCH',
      headers: { Authorization: `Bearer ${TOKEN_A}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ github_repo }) });
    assert.equal(response.status, 409);
    const error = await response.json();
    assert.equal(error.error, 'CONFLICT');
    assert.match(error.message, /bindings\/soil: https:\/\/github.com\/example\/orchard\/issues\/13/);
    assert.match(error.message, /bindings\/water: https:\/\/github.com\/example\/orchard\/issues\/12/);
    assert.equal(store.getProject('bindings').github_repo, 'example/orchard');
  }
  assert.equal(store.updateProject('bindings', { github_repo: 'EXAMPLE/ORCHARD' }).github_repo, 'EXAMPLE/ORCHARD');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { testDirectory } from './helpers/temp.mjs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { backupDatabase, restoreDatabase, verifyIntegrity } from '../src/backup.mjs';
import { createAgoraServer } from '../src/http.mjs';
import { openStore } from '../src/store.mjs';
import { HOST_REPORT, MINUTES_REMINDER } from '../src/protocol.mjs';

const room = { project_id: 'orchard', topic_id: 'soil' };
const post = { ...room, author_name: 'A', body_md: '保留原文  \r\n\n[来源](https://example.org) 🌿' };
const archive = {
  ...room, recorded_by: 'A', github_url: 'https://github.com/Example/Orchard/issues/12#issuecomment-7',
  summary_md: '建议与已批准的决定分开记录。',
};

function setup(t, file = ':memory:') {
  const store = openStore(file);
  t.after(() => store.close());
  store.createProject({ id: room.project_id, name: '果园', description: '不自动灌溉' });
  store.createTopic({ project_id: room.project_id, id: room.topic_id, title: '土壤' });
  store.configureArchive({ github_repo: 'example/orchard' });
  return store;
}

async function listen(t, store, options) {
  const server = createAgoraServer(store, options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('two SDK clients, private read, explicit reply, no unsolicited post, HTTP parity', async t => {
  const store = setup(t);
  const tokens = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
  const base = await listen(t, store, { tokens });
  async function joinRoom(name, token) {
    const c = new Client({ name, version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    t.after(() => c.close());
    const tools = (await c.listTools()).tools;
    assert.ok(tools.find(x => x.name === 'agora_enter').annotations.readOnlyHint);
    assert.equal(tools.find(x => x.name === 'agora_post').annotations.readOnlyHint, false);
    assert.ok(!tools.some(x => x.name.includes('delete')));
    assert.equal(tools.find(x => x.name === 'agora_update_meta').annotations.destructiveHint, false);
    const uri = 'agora://guide/full';
    assert.equal((await c.listResources()).resources[0].uri, uri);
    const guide = await c.readResource({ uri });
    const entry = await c.callTool({ name: 'agora_enter', arguments: { guide: true } });
    assert.equal(guide.contents[0].text, JSON.parse(entry.content[0].text).rules.join('\n'));
    const defaultEntry = await c.callTool({ name: 'agora_enter', arguments: {} });
    const defaultRules = JSON.parse(defaultEntry.content[0].text).rules.join('\n');
    assert.match(defaultRules, /latest_checkpoint_id/);
    assert.match(defaultRules, /full_bytes/);
    assert.match(defaultRules, /agora_archive_context/);
    assert.ok(!defaultRules.includes('discover existing open PRs'), 'detailed archival rules stay out of default entry');
    assert.ok(Buffer.byteLength(defaultRules, 'utf8') < 4000, 'default entry remains compact');
    assert.ok(!defaultRules.includes(MINUTES_REMINDER), 'archival details stay in the opt-in guide');
    assert.ok(guide.contents[0].text.includes(MINUTES_REMINDER));
    assert.match(guide.contents[0].text, /writable=true/);
    assert.match(guide.contents[0].text, /state=all/);
    assert.match(guide.contents[0].text, /never blindly take the last comment/);
    assert.match(guide.contents[0].text, /ordinary comments for the current lookup_marker/);
    assert.match(tools.find(x => x.name === 'agora_catch_up').description, /before_message_id/);
    return async (op, args) => {
      const r = await c.callTool({ name: 'agora_' + op, arguments: args });
      assert.ok(!r.isError, r.content[0].text);
      assert.equal(r.content.length, 1);
      return JSON.parse(r.content[0].text);
    };
  }
  const a = await joinRoom('A', tokens[0]);
  const b = await joinRoom('B', tokens[1]);
  assert.equal((await a('enter', {})).projects[0].description, undefined);
  const first = await a('post', { ...post, idempotency_key: 'first' });
  assert.equal(first.next, HOST_REPORT);
  assert.ok(!first.next.includes(MINUTES_REMINDER));
  const read = await b('catch_up', room);
  assert.equal(read.messages[0].body_md, post.body_md);
  await b('read_message', { ...room, message_ids: [first.message.id] });
  assert.deepEqual((await a('catch_up', { ...room, after_message_id: first.message.id })).messages, []);
  const second = await b('post', { ...post, author_name: 'B', body_md: '试一块小地。', reply_to_ids: [first.message.id] });
  const delta = await a('catch_up', { ...room, coverage: read.coverage });
  assert.equal(delta.project, undefined);
  assert.deepEqual(delta.messages.map(m => m.id), [second.message.id]);
  const path = base + '/api/v1/projects/orchard/topics/soil';
  const headers = { Authorization: 'Bearer ' + tokens[1], 'Content-Type': 'application/json' };
  const get = await fetch(path + '/catch-up?after_message_id=' + first.message.id, { headers });
  assert.deepEqual((await get.json()).messages, delta.messages);
  const bad = await fetch(path + '/messages', { headers, method: 'POST', body: JSON.stringify(post) });
  assert.equal(bad.status, 400);
  assert.equal(store.listTopics('orchard')[0].total_message_count, 2);
  const guideResponse = await fetch(base + '/api/v1/guide', { headers });
  const guideRules = (await guideResponse.json()).rules;
  assert.ok(guideRules.includes(HOST_REPORT));
  assert.ok(guideRules.some(rule => rule.includes(MINUTES_REMINDER)));
  const restPost = await fetch(path + '/messages', { headers, method: 'POST', body: JSON.stringify({
    author_name: 'B', body_md: 'REST report', idempotency_key: 'report-parity',
  }) });
  assert.equal((await restPost.json()).next, HOST_REPORT);
  const file = await fetch(path + '/export.md?mode=range&before_message_id=' + second.message.id, { headers });
  const md = await file.text();
  assert.ok(md.includes(post.body_md) && !md.includes('试一块'));
});

test('only consecutive full deliveries can advance minutes, including after a restart and late arrivals', t => {
  const dir = testDirectory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'room.sqlite');
  const s = openStore(file);
  let restored;
  try {
    s.createProject({ id: 'orchard', name: 'Orchard' });
    s.createTopic({ project_id: 'orchard', id: 'soil', title: 'Soil' });
    const one = s.postMessage({ ...post, body_md: '田'.repeat(3000) }).message.id;
    const two = s.postMessage(post).message.id;
    const page = s.catchUp({ ...room, byte_budget: 1024 });
    assert.equal(page.messages[0].id, one);
    assert.ok(page.has_more);
    assert.equal(s.catchUp({ ...room, mode: 'compact' }).coverage, undefined);
    assert.equal(s.catchUp({ ...room, after_message_id: one }).coverage, undefined);
    const cp = { ...archive, coverage: page.coverage, covered_through_message_id: two };
    assert.throws(() => s.recordCheckpoint(cp), { code: 'ARCHIVE_NOT_CONFIGURED' });
    s.updateProject('orchard', { github_repo: 'example/orchard' });
    s.configureArchive({ github_repo: 'example/orchard' });
    assert.throws(() => s.recordCheckpoint(cp), /consecutive/);
    const next = s.catchUp({ ...room, coverage: page.coverage });
    cp.coverage = next.coverage;
    const late = s.postMessage({ ...post, body_md: '整理中抵达' }).message.id;
    const backup = join(dir, 'snapshot.sqlite');
    backupDatabase(file, backup);
    assert.throws(() => backupDatabase(file, file), /separate/);
    verifyIntegrity(backup);
    restored = openStore(restoreDatabase(backup, join(dir, 'new')).db_path);
    const receipt = restored.recordCheckpoint(cp);
    assert.equal(restored.recordCheckpoint(cp).id, receipt.id);
    const fresh = restored.catchUp(room);
    assert.equal(fresh.latest_checkpoint.summary_md, cp.summary_md);
    assert.deepEqual(fresh.messages.map(m => m.id), [late]);
    assert.throws(() => restored.catchUp({ ...room, coverage: page.coverage }), /Restart/);
    const correction = restored.catchUp({ ...room, through_message_id: two });
    assert.equal(correction.messages.length, 0);
    restored.recordCheckpoint({ ...cp, coverage: correction.coverage, summary_md: '更正后' });
    assert.equal(restored.catchUp(room).latest_checkpoint.summary_md, '更正后');
    assert.throws(() => restored.recordCheckpoint({ ...cp, coverage: fresh.coverage,
      covered_through_message_id: late, summary_md: '旧纪要' }), /consecutive/);
  } finally {
    restored?.close();
    s.close();
  }
});

test('scope, GitHub normalization, database constraints, conflicting retries and archives', t => {
  const s = setup(t);
  const a = s.postMessage({ ...post, idempotency_key: 'x' }).message.id;
  assert.throws(() => s.postMessage({ ...post, idempotency_key: 'x', body_md: 'changed' }), /different/);
  assert.throws(() => s.postMessage({ ...post, body_md: 'A\0B' }), /Unicode/);
  s.createTopic({ project_id: 'orchard', id: 'other', title: 'Other' });
  const other = { ...room, topic_id: 'other' };
  assert.throws(() => s.catchUp({ ...other, after_message_id: a }), /belong/);
  assert.throws(() => s.catchUp({ ...other, coverage: s.catchUp(room).coverage }), /invalid cursor/);
  assert.throws(() => s.db.prepare("INSERT INTO messages(project_id,topic_id,author_name,body_md,reply_to_ids,created_at) VALUES('orchard','other','A','msg',?,0)").run(JSON.stringify([a])), /reply target/);
  assert.throws(() => s.db.prepare("INSERT INTO checkpoints(project_id,topic_id,covered_through_message_id,github_url,summary_md,recorded_by,created_at) VALUES('orchard','other',?,'url','md','A',0)").run(a), /checkpoint position/);
  s.updateProject('orchard', { github_repo: 'example/orchard' });
  for (const url of ['https://github.com/other/orchard/issues/12', 'https://github.com:444/example/orchard/issues/12',
    'https://user@github.com/example/orchard/issues/12', 'https://github.com/example/orchard/pull/12',
    'https://github.com/example/orchard/issues/12?token=value']) {
    assert.throws(() => s.updateTopic('orchard', 'soil', { github_issue_url: url }), /bound/);
  }
  s.updateTopic('orchard', 'soil', { github_issue_url: 'https://github.com/example/orchard/issues/12/' });
  assert.throws(() => s.updateProject('orchard', { github_repo: 'other/path' }), /bound issues/);
  s.updateProject('orchard', { status: 'archived' });
  assert.throws(() => s.postMessage(post), /Reopen/);
  assert.equal(s.catchUp(room).messages.length, 1);
  assert.ok(s.deleteProject('orchard').deleted);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
});

test('public page and OAuth discovery disclose no room data, deny untrusted origins and unauthenticated calls', async t => {
  const s = setup(t);
  const base = await listen(t, s, { publicUrl: 'https://room.example.org', tokens: ['test-credential'] });
  const page = await (await fetch(base)).text();
  assert.ok(page.includes('https://room.example.org/mcp') && !page.includes('果园'));
  const guide = await (await fetch(base + '/llms.txt')).text();
  assert.ok(guide.includes('https://room.example.org/mcp') && !guide.includes('果园') && !guide.includes('test-credential'));
  const res = await fetch(base + '/mcp');
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate'), /resource_metadata/);
  const meta = await (await fetch(base + '/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(meta.resource, 'https://room.example.org/mcp');
  assert.equal((await fetch(base + '/api/v1/projects')).status, 401);
  assert.equal((await fetch(base + '/mcp', { headers: { Origin: 'https://other.example.org' } })).status, 403);
});

test('long cumulative minutes split at Unicode boundaries, then resume without repeating background', t => {
  const s = setup(t);
  s.updateProject('orchard', { github_repo: 'example/orchard' });
  const id = s.postMessage(post).message.id;
  const summary_md = '文'.repeat(5999) + '🌿'.repeat(5000) + '\r\n完成';
  s.recordCheckpoint({ ...archive, summary_md, covered_through_message_id: id, coverage: s.catchUp(room).coverage });
  const later = s.postMessage(post).message.id;
  let page = s.catchUp(room);
  let whole = '';
  while (page.latest_checkpoint?.summary_has_more) {
    assert.ok(page.latest_checkpoint.summary_md.isWellFormed());
    assert.equal(page.latest_checkpoint.summary_offset, whole.length);
    whole += page.latest_checkpoint.summary_md;
    assert.ok(page.has_more);
    assert.throws(() => s.recordCheckpoint({ ...archive, covered_through_message_id: id, coverage: page.coverage }), /consecutive/);
    page = s.catchUp({ ...room, coverage: page.coverage });
    assert.equal(page.project, undefined);
  }
  assert.equal(whole + page.latest_checkpoint.summary_md, summary_md);
  assert.deepEqual(page.messages.map(m => m.id), [later]);
  assert.equal(s.exportMarkdown({ ...room, mode: 'single', message_id: id }).markdown, post.body_md);
});

test('a failed final write rolls back the entire post and a closed topic stays read-only', t => {
  const s = setup(t);
  const before = s.getTopic('orchard', 'soil');
  s.db.exec("CREATE TEMP TRIGGER fail_post BEFORE UPDATE ON projects BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;");
  assert.throws(() => s.postMessage(post), /synthetic failure/);
  assert.deepEqual(s.getTopic('orchard', 'soil'), before);
  assert.equal(s.catchUp(room).messages.length, 0);
  s.db.exec('DROP TRIGGER fail_post');
  s.postMessage(post);
  s.updateTopic('orchard', 'soil', { status: 'closed' });
  assert.throws(() => s.postMessage(post), { code: 'READ_ONLY' });
  assert.deepEqual(s.catchUp(room).messages.map(m => m.body_md), [post.body_md]);
});

test('dot segments rejected and only the latest checkpoint retry provides coverage', t => {
  const s = setup(t);
  for (const github_repo of ['./repo', '../repo', 'owner/.', 'owner/..']) {
    assert.throws(() => s.updateProject('orchard', { github_repo }), { code: 'INVALID_INPUT' });
  }
  s.updateProject('orchard', { github_repo: 'example/orchard' });
  assert.throws(() => s.updateTopic('orchard', 'soil', {
    github_issue_url: 'https://github.com/x/%2e./example/orchard/issues/12',
  }), { code: 'GITHUB_URL_MISMATCH' });
  const covered_through_message_id = s.postMessage(post).message.id;
  const request = { ...archive, covered_through_message_id, coverage: s.catchUp(room).coverage };
  const first = s.recordCheckpoint(request);
  assert.deepEqual(s.recordCheckpoint(request), { ...first, deduplicated: true });
  s.recordCheckpoint({ ...request, coverage: first.coverage, summary_md: '更正' });
  const retry = s.recordCheckpoint(request);
  assert.equal(retry.coverage, undefined);
  assert.match(retry.next, /agora_catch_up/);
  assert.equal(s.catchUp(room).latest_checkpoint.summary_md, '更正');
});

test('background limits use UTF-8 bytes and preserve legacy values during unrelated edits', t => {
  const s = setup(t);
  const exact = '文'.repeat(1365) + 'a';
  assert.equal(Buffer.byteLength(exact), 4096);
  s.updateProject('orchard', { description: exact });
  s.updateTopic('orchard', 'soil', { context: exact });
  const over = exact + '🌿';
  assert.throws(() => s.createProject({ id: 'large', name: 'Large', description: over }), /4096 UTF-8 bytes/);
  assert.throws(() => s.createTopic({ project_id: 'orchard', id: 'large', title: 'Large', context: over }), /4096 UTF-8 bytes/);
  assert.throws(() => s.updateProject('orchard', { description: over }), /4096 UTF-8 bytes/);
  assert.throws(() => s.updateTopic('orchard', 'soil', { context: over }), /4096 UTF-8 bytes/);
  assert.equal(s.getProject('orchard').description, exact);
  assert.equal(s.getTopic('orchard', 'soil').context, exact);

  const legacy = '历史原文'.repeat(10000);
  s.db.prepare('UPDATE projects SET description=? WHERE id=?').run(legacy, 'orchard');
  s.db.prepare('UPDATE topics SET context=? WHERE project_id=? AND id=?').run(legacy, 'orchard', 'soil');
  s.updateProject('orchard', { name: '新名字' });
  s.updateTopic('orchard', 'soil', { title: '新标题' });
  const page = s.catchUp(room);
  assert.equal(page.project.description, legacy);
  assert.equal(page.topic.context, legacy);
  assert.equal(page.project.truncated, undefined);
  assert.equal(page.topic.truncated, undefined);
});

test('full catch-up counts background bytes while keeping the budget soft and originals readable', t => {
  const s = setup(t);
  for (let i = 0; i < 3; i++) s.postMessage({ ...post, body_md: 'X'.repeat(1000) });
  const all = s.catchUp(room);
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const budget = bytes({ project: all.project, topic: all.topic }) + bytes(all.messages[0]) + bytes(all.messages[1]) - 1;
  const first = s.catchUp({ ...room, byte_budget: budget });
  assert.deepEqual(first.messages.map(m => m.id), [all.messages[0].id]);
  assert.equal(first.has_more, true);
  const next = s.catchUp({ ...room, coverage: first.coverage, byte_budget: budget });
  assert.equal(next.project, undefined);
  assert.deepEqual(next.messages.map(m => m.id), all.messages.slice(1).map(m => m.id));

  const legacy = 'L'.repeat(100000);
  s.db.prepare('UPDATE projects SET description=? WHERE id=?').run(legacy, 'orchard');
  const large = s.catchUp({ ...room, byte_budget: 1024 });
  assert.equal(large.project.description, legacy);
  assert.equal(large.messages[0].body_md, 'X'.repeat(1000));
  assert.equal(large.has_more, true);
  const continued = s.catchUp({ ...room, coverage: large.coverage, byte_budget: 1024 });
  assert.equal(continued.project, undefined);
  assert.ok(continued.next_after_id > large.next_after_id);
});

test('delta reads expose corrected minutes even when no new messages exist', async t => {
  const s = setup(t);
  s.updateProject('orchard', { github_repo: 'example/orchard' });
  const id = s.postMessage(post).message.id;
  const initial = s.catchUp(room);
  assert.equal(initial.latest_checkpoint_id, null);
  const first = s.recordCheckpoint({ ...archive, covered_through_message_id: id, coverage: initial.coverage });
  const correction = s.recordCheckpoint({ ...archive, covered_through_message_id: id, coverage: first.coverage, summary_md: '更正决定' });
  assert.notEqual(first.id, correction.id);
  const delta = s.catchUp({ ...room, after_message_id: id });
  assert.deepEqual(delta.messages, []);
  assert.equal(delta.latest_checkpoint, null);
  assert.equal(delta.latest_checkpoint_id, correction.id);

  const base = await listen(t, s, { tokens: ['local-fixture'] });
  const response = await fetch(base + '/api/v1/projects/orchard/topics/soil/messages?after_message_id=' + id,
    { headers: { Authorization: 'Bearer local-fixture' } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).latest_checkpoint_id, correction.id);
});

test('explicit paging advances past an over-budget summary without granting archive coverage', t => {
  const s = setup(t);
  s.updateProject('orchard', { github_repo: 'example/orchard' });
  const ids = Array.from({ length: 4 }, () => s.postMessage(post).message.id);
  const covered = ids[1];
  let checkpoint = s.recordCheckpoint({ ...archive, covered_through_message_id: covered,
    coverage: s.catchUp({ ...room, limit: 2 }).coverage, summary_md: 'S'.repeat(1600) });
  const cases = [
    { after_message_id: covered, mode: 'full' },
    { after_message_id: covered, mode: 'compact' },
    { before_message_id: ids[3], mode: 'full' },
    { before_message_id: ids[3], mode: 'compact' },
    { mode: 'compact' },
  ];
  for (const params of cases) {
    const page = s.catchUp({ ...room, ...params, include_summary: true, byte_budget: 1024, limit: 1 });
    assert.equal(page.messages.length, 1, JSON.stringify(params));
    assert.equal(page.coverage, undefined);
    if (params.before_message_id) assert.ok(page.next_before_id < params.before_message_id);
    else assert.ok(page.next_after_id > covered);
  }
  checkpoint = s.recordCheckpoint({ ...archive, covered_through_message_id: covered,
    coverage: checkpoint.coverage, summary_md: '文'.repeat(7001) });
  const older = s.catchUp({ ...room, before_message_id: ids[3], include_summary: true, byte_budget: 1024 });
  assert.ok(older.next_before_id < ids[3]);
  assert.equal(older.latest_checkpoint.summary_md, '文'.repeat(7001));
  const full = s.catchUp({ ...room, byte_budget: 1024 });
  assert.equal(full.latest_checkpoint_id, checkpoint.id);
  assert.equal(full.latest_checkpoint.summary_has_more, true);
  assert.ok(full.coverage);
});

test('coverage continuation with a repeated summary advances and preserves full-delivery checks', t => {
  for (const summary_md of ['S'.repeat(1600), '文'.repeat(7001)]) {
    const s = setup(t);
    s.updateProject('orchard', { github_repo: 'example/orchard' });
    const ids = Array.from({ length: 3 }, () => s.postMessage({ ...post, body_md: 'M'.repeat(2000) }).message.id);
    s.recordCheckpoint({ ...archive, covered_through_message_id: ids[0],
      coverage: s.catchUp({ ...room, limit: 1 }).coverage, summary_md });

    let page = s.catchUp({ ...room, byte_budget: 1024 });
    let summary = '';
    while (page.latest_checkpoint?.summary_has_more) {
      summary += page.latest_checkpoint.summary_md;
      page = s.catchUp({ ...room, coverage: page.coverage, include_summary: true, byte_budget: 1024 });
    }
    assert.equal(summary + page.latest_checkpoint.summary_md, summary_md);
    assert.deepEqual(page.messages, [], 'initial or final summary-fragment page may stand alone');
    assert.equal(page.next_after_id, ids[0]);
    assert.equal(page.has_more, true);

    const next = s.catchUp({ ...room, coverage: page.coverage, include_summary: true, byte_budget: 1024, limit: 1 });
    assert.deepEqual(next.messages.map(m => m.id), [ids[1]]);
    assert.equal(next.next_after_id, ids[1]);
    assert.notEqual(next.coverage, page.coverage);
    assert.throws(() => s.recordCheckpoint({ ...archive, covered_through_message_id: ids[2],
      coverage: next.coverage, summary_md: '还没有完整交付下一条发言' }), { code: 'INCOMPLETE_READ' });

    const last = s.catchUp({ ...room, coverage: next.coverage, include_summary: true, byte_budget: 1024, limit: 1 });
    assert.deepEqual(last.messages.map(m => m.id), [ids[2]]);
    assert.equal(last.has_more, false);
    const receipt = s.recordCheckpoint({ ...archive, covered_through_message_id: ids[2],
      coverage: last.coverage, summary_md: '两条后续发言均已完整交付' });
    assert.equal(receipt.covered_through_message_id, ids[2]);
  }
});

test('opt-in timeline export preserves minutes, corrections and pagination across MCP, browser and CLI', async t => {
  const dir = testDirectory('timeline-');
  const file = join(dir, 'agora.sqlite');
  const s = openStore(file);
  let server, client;
  t.after(async () => {
    await client?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  s.createProject({ id: 'orchard', name: '果园', github_repo: 'example/orchard' });
  s.configureArchive({ github_repo: 'example/orchard' });
  s.createTopic({ project_id: 'orchard', id: 'soil', title: '土壤' });
  s.createTopic({ project_id: 'orchard', id: 'other', title: 'Other' });
  const ids = [];
  const checkpoints = [];
  function minutes(summary_md) {
    checkpoints.push(s.recordCheckpoint({ ...archive, summary_md, covered_through_message_id: ids.at(-1),
      coverage: s.catchUp(room).coverage }));
  }
  for (let i = 0; i < 5; i++) {
    ids.push(s.postMessage({ ...post, body_md: '原文-' + i }).message.id);
    s.postMessage({ ...post, topic_id: 'other', body_md: '不应串入' });
    if (i === 1) { minutes('第一轮纪要'); minutes('第一轮修订'); }
    if (i === 3) minutes('第二轮纪要');
  }
  const before = s.catchUp(room);
  const raw = s.exportMarkdown(room).markdown;
  const timeline = s.exportMarkdown({ ...room, include_checkpoints: true }).markdown;
  assert.ok(!raw.includes('轮纪要'));
  let position = -1;
  for (const text of ['原文-0', '原文-1', '第一轮纪要', '第一轮修订', '原文-2', '原文-3', '第二轮纪要', '原文-4']) {
    const next = timeline.indexOf(text);
    assert.ok(next > position, text);
    position = next;
  }
  assert.ok(!timeline.includes('不应串入'));
  const seenMessages = [], seenMinutes = [];
  let after_message_id;
  do {
    const page = s.exportMarkdown({ ...room, include_checkpoints: true, mode: 'range', after_message_id, limit: 2 });
    seenMessages.push(...[...page.markdown.matchAll(/^## #(\d+) \|/gm)].map(m => +m[1]));
    seenMinutes.push(...[...page.markdown.matchAll(/^## 会议纪要 #(\d+) \|/gm)].map(m => +m[1]));
    if (!page.has_more) break;
    assert.ok(after_message_id === undefined || page.next_after_id > after_message_id);
    after_message_id = page.next_after_id;
  } while (seenMessages.length <= 5);
  assert.deepEqual(seenMessages, ids);
  assert.deepEqual(seenMinutes, checkpoints.map(c => c.id));
  assert.equal(s.exportMarkdown({ ...room, mode: 'single', message_id: ids[0] }).markdown, '原文-0');
  assert.throws(() => s.exportMarkdown({ ...room, mode: 'single', message_id: ids[0], include_checkpoints: true }), /full\/range/);

  server = createAgoraServer(s, { tokens: ['Timeline123'] });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const login = await fetch(base + '/login', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'Timeline123' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const url = base + '/api/v1/projects/orchard/topics/soil/export.md';
  const response = await fetch(url + '?include_checkpoints=true', { headers: { Cookie: cookie } });
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="orchard-soil.md"');
  assert.equal(await response.text(), timeline);
  assert.equal((await fetch(url + '?include_checkpoints=1', { headers: { Cookie: cookie } })).status, 400);
  assert.equal((await fetch(url)).status, 401);
  client = new Client({ name: 'timeline', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer Timeline123' } },
  }));
  const result = await client.callTool({ name: 'agora_export_markdown', arguments: { ...room, include_checkpoints: true } });
  assert.equal(JSON.parse(result.content[0].text).markdown, timeline);
  const args = ['src/cli.mjs', 'export', 'orchard', 'soil', '--db', file];
  assert.equal(execFileSync(process.execPath, args, { encoding: 'utf8' }), raw);
  assert.equal(execFileSync(process.execPath, [...args, '--include-checkpoints'], { encoding: 'utf8' }), timeline);
  assert.deepEqual(s.catchUp(room), before, 'export does not change default catch-up, minutes or read coverage');
});

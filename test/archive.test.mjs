import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openStore } from '../src/store.mjs';
import { createAgoraServer } from '../src/http.mjs';
import { backupDatabase, restoreDatabase } from '../src/backup.mjs';
import { testDirectory } from './helpers/temp.mjs';

const archiveRepo = 'example/private-minutes';
const sourceRepo = 'example/source';
function setup(s, pid = 'source', tid = 'update') {
  s.createProject({ id: pid, name: pid, github_repo: sourceRepo });
  s.createTopic({ project_id: pid, id: tid, title: tid, github_issue_url: 'https://github.com/example/source/issues/1' });
  const room = { project_id: pid, topic_id: tid };
  s.postMessage({ ...room, author_name: 'A', body_md: 'Discussion ' + pid + '/' + tid });
  return room;
}
function record(s, room, github_url, summary_md = 'Cumulative minutes') {
  const page = s.catchUp(room);
  return s.recordCheckpoint({ ...room, github_url, summary_md, recorded_by: 'A',
    coverage: page.coverage, covered_through_message_id: page.next_after_id });
}

test('private archive bindings are independent of source Issues and remain stable across default changes', () => {
  const s = openStore(':memory:');
  try {
    const a = setup(s), b = setup(s, 'other');
    assert.equal(s.archiveContext(a).status, 'needs_configuration');
    assert.throws(() => record(s, a, 'https://github.com/example/source/issues/1'), { code: 'ARCHIVE_NOT_CONFIGURED' });
    assert.equal(s.getLatestCheckpoint(a.project_id, a.topic_id), null);
    s.configureArchive({ github_repo: archiveRepo });
    const context = s.archiveContext(a);
    assert.equal(context.status, 'needs_issue');
    assert.equal(context.fallback_allowed, false);
    assert.notEqual(context.lookup_marker, s.archiveContext(b).lookup_marker);
    const url = 'https://github.com/example/private-minutes/issues/101#issuecomment-20';
    const first = record(s, a, url);
    assert.equal(s.getTopic('source', 'update').github_issue_url, 'https://github.com/example/source/issues/1');
    assert.equal(s.getTopic('source', 'update').archive_issue_url, url.split('#')[0]);
    assert.throws(() => record(s, b, url), { code: 'CONFLICT' });
    assert.equal(s.getLatestCheckpoint('other', 'update'), null);
    assert.equal(s.getTopic('other', 'update').archive_issue_url, null);
    record(s, b, 'https://github.com/example/private-minutes/issues/102');
    s.configureArchive({ github_repo: null });
    assert.equal(s.archiveContext(a).target_url, url.split('#')[0]);
    assert.equal(record(s, a, url).id, first.id);
    assert.equal(record(s, a, url).deduplicated, true);
    record(s, a, url, 'Revised minutes');
    assert.throws(() => s.updateTopic('source', 'update', { archive_issue_url: null }), /established archive/);
    assert.throws(() => record(s, a, 'https://github.com/example/source/issues/1'), { code: 'GITHUB_URL_MISMATCH' });
    assert.equal(s.archiveContext(a).latest_archive_url, url);
  } finally { s.close(); }
});

test('recreated topics get a distinct archive marker while clears and normal retries retain their binding', () => {
  const s = openStore(':memory:');
  try {
    let room = setup(s);
    s.configureArchive({ github_repo: archiveRepo });
    for (const remove of [() => s.deleteTopic('source', 'update'), () => s.deleteProject('source'), () => s.deleteAllProjects()]) {
      const before = s.archiveContext(room);
      assert.equal(before.history_lookup_marker, '<!-- agora-archive:v1 project=source topic=update source=example/source -->');
      assert.equal(s.archiveContext(room).lookup_marker, before.lookup_marker, 'ordinary lookup is stable');
      remove();
      if (!s.listProjects().length) room = setup(s);
      else s.createTopic({ project_id: 'source', id: 'update', title: 'New meeting' });
      const after = s.archiveContext(room);
      assert.notEqual(after.lookup_marker, before.lookup_marker, 'recreated topic must not silently match the old meeting');
      assert.equal(after.history_lookup_marker, before.history_lookup_marker, 'old meetings remain discoverable for an explicit resume choice');
      assert.equal(after.archive_issue_url, null);
    }
    s.postMessage({ ...room, author_name: 'A', body_md: 'New meeting body' });
    const url = 'https://github.com/example/private-minutes/issues/280#issuecomment-8';
    const first = record(s, room, url), bound = s.archiveContext(room);
    assert.equal(record(s, room, url).id, first.id);
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM checkpoints').get().n, 1);
    s.clearTopic('source', 'update');
    const cleared = s.archiveContext(room);
    assert.equal(cleared.lookup_marker, bound.lookup_marker);
    assert.equal(cleared.target_url, bound.target_url);
    s.postMessage({ ...room, author_name: 'A', body_md: 'Continue after local clear' });
    record(s, room, url, 'Continue in the same archive');
    assert.equal(s.archiveContext(room).target_url, bound.target_url);
  } finally { s.close(); }
});

test('PR minutes require a saved choice and an ordinary comment on the verified current binding', () => {
  const s = openStore(':memory:');
  try {
    const room = setup(s);
    s.configureArchive({ github_repo: archiveRepo });
    s.updateTopic('source', 'update', { development_branch: 'feat/update', github_pr_url: 'https://github.com/example/source/pull/11' });
    const url = 'https://github.com/example/source/pull/11#issuecomment-30';
    assert.equal(s.archiveContext(room).status, 'needs_choice');
    assert.throws(() => record(s, room, url), { code: 'ARCHIVE_CHOICE_REQUIRED' });
    s.updateTopic('source', 'update', { archive_destination: 'pull_request' });
    for (const invalid of [
      'https://github.com/example/source/pull/11',
      'https://github.com/example/source/pull/11#discussion_r10',
      'https://github.com/example/source/pull/11#pullrequestreview-10',
      'https://github.com/example/source/pull/12#issuecomment-30',
      'https://github.com/other/source/pull/11#issuecomment-30',
      'https://github.com/example/source/issues/11#issuecomment-30',
      'https://github.com/example/source/pull/11?token=x#issuecomment-30',
      'https://github.com/example/%2e%2e/source/pull/11#issuecomment-30',
      'https://user@github.com/example/source/pull/11#issuecomment-30',
    ]) assert.throws(() => record(s, room, invalid), { code: 'GITHUB_URL_MISMATCH' }, invalid);
    const first = record(s, room, url);
    assert.equal(s.getTopic('source', 'update').archive_issue_url, null);
    s.updateTopic('source', 'update', { archive_destination: 'private_issue' });
    record(s, room, 'https://github.com/example/private-minutes/issues/103#issuecomment-31', 'Private revision');
    const retry = record(s, room, url);
    assert.equal(retry.id, first.id);
    assert.equal(retry.coverage, undefined, 'historical retry cannot advance the latest minutes');
    s.updateTopic('source', 'update', { archive_destination: 'pull_request' });
    s.updateTopic('source', 'update', { github_pr_url: 'https://github.com/example/source/pull/12' });
    assert.equal(s.archiveContext(room).status, 'needs_choice');
    s.updateTopic('source', 'update', { archive_destination: 'pull_request' });
    assert.throws(() => s.updateTopic('source', 'update', { github_pr_url: null, archive_destination: 'pull_request' }), { code: 'ARCHIVE_TARGET_UNBOUND' });
    assert.throws(() => s.updateProject('source', { github_repo: 'other/source' }), /pull\/12/);
    s.updateTopic('source', 'update', { development_branch: 'feat/next' });
    const next = s.archiveContext(room);
    assert.equal(next.github_pr_url, null);
    assert.equal(next.destination, 'private_issue');
    assert.equal(next.suggest_draft_pr, true);
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM checkpoints').get().n, 2);
    s.createTopic({ project_id: 'source', id: 'explicit-private', title: 'Explicit private archive',
      development_branch: 'feat/private', archive_destination: 'private_issue' });
    s.updateTopic('source', 'explicit-private', { github_pr_url: 'https://github.com/example/source/pull/13' });
    const discovered = s.archiveContext({ project_id: 'source', topic_id: 'explicit-private' });
    assert.equal(discovered.selection, 'saved', 'discovering a verified PR must not discard an explicit private destination');
    assert.equal(discovered.destination, 'private_issue');
    assert.equal(discovered.status, 'needs_issue', 'a saved choice does not prompt again when PR metadata is filled');
  } finally { s.close(); }
});

test('old archive records and URLs survive migration, retries, new private archives and snapshot restore', () => {
  const dir = testDirectory('archive-migration-'), file = join(dir, 'old.sqlite');
  let s, restored;
  try {
    s = openStore(file);
    const room = setup(s);
    const page = s.catchUp(room), legacyUrl = 'https://github.com/example/source/issues/1#issuecomment-5';
    s.db.prepare(`INSERT INTO checkpoints(project_id,topic_id,covered_through_message_id,github_url,summary_md,recorded_by,created_at)
      VALUES(?,?,?,?,?,?,?)`).run('source', 'update', page.next_after_id, legacyUrl, 'Legacy summary', 'A', Date.now());
    const before = s.catchUp(room);
    delete before.topic.archive_instance_id;
    s.db.exec('DROP INDEX idx_topic_archive_issue; DROP TABLE archive_settings');
    for (const name of ['archive_issue_url', 'github_pr_url', 'development_branch', 'archive_destination', 'archive_instance_id']) s.db.exec('ALTER TABLE topics DROP COLUMN ' + name);
    s.close(); s = openStore(file);
    const after = s.catchUp(room), migratedMarker = s.archiveContext(room).lookup_marker;
    assert.match(after.topic.archive_instance_id, /^[a-f0-9]{32}$/);
    delete after.topic.archive_instance_id;
    assert.deepEqual(after, before);
    s.close(); s = openStore(file);
    assert.equal(s.archiveContext(room).lookup_marker, migratedMarker, 'upgrade identity is assigned once and survives restart');
    const old = record(s, room, legacyUrl, 'Legacy summary');
    assert.equal(old.deduplicated, true);
    assert.throws(() => record(s, room, legacyUrl, 'New summary'), { code: 'ARCHIVE_NOT_CONFIGURED' });
    s.configureArchive({ github_repo: archiveRepo });
    const url = 'https://github.com/example/private-minutes/issues/200';
    record(s, room, url, 'New summary');
    assert.deepEqual(s.db.prepare('SELECT github_url FROM checkpoints ORDER BY id').all().map(r => r.github_url), [legacyUrl, url]);
    const snapshot = join(dir, 'snapshot.sqlite');
    backupDatabase(file, snapshot);
    restored = openStore(restoreDatabase(snapshot, join(dir, 'restored')).db_path);
    assert.equal(restored.getArchiveRepository(), archiveRepo);
    assert.equal(restored.archiveContext(room).target_url, url);
    assert.equal(restored.archiveContext(room).lookup_marker, migratedMarker);
    assert.equal(restored.catchUp(room).latest_checkpoint.summary_md, 'New summary');
  } finally { restored?.close(); s?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('MCP, HTTP and CLI expose the same archive settings and context without performing GitHub writes', async t => {
  const dir = testDirectory('archive-interfaces-'), file = join(dir, 'agora.sqlite');
  const s = openStore(file);
  const room = setup(s);
  let client, server;
  t.after(async () => {
    await client?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    s.close(); rmSync(dir, { recursive: true, force: true });
  });
  server = createAgoraServer(s, { tokens: ['ArchiveFixture902'] });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = { Authorization: 'Bearer ArchiveFixture902', 'Content-Type': 'application/json' };
  assert.equal((await fetch(base + '/api/v1/archive-settings')).status, 401);
  assert.equal((await fetch(base + '/api/v1/archive-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ github_repo: archiveRepo }) })).status, 401);
  assert.equal(s.getArchiveRepository(), null);
  const configured = await fetch(base + '/api/v1/archive-settings', { method: 'POST', headers, body: JSON.stringify({ github_repo: archiveRepo }) });
  assert.equal(configured.status, 201);
  const path = '/api/v1/projects/source/topics/update';
  const binding = await fetch(base + path, { method: 'PATCH', headers, body: JSON.stringify({
    development_branch: 'feat/update', github_pr_url: 'https://github.com/example/source/pull/11', archive_destination: 'private_issue',
  }) });
  assert.equal(binding.status, 200);
  const context = await (await fetch(base + path + '/archive-context', { headers })).json();
  assert.equal(context.selection, 'saved');
  assert.equal(context.destination, 'private_issue');
  client = new Client({ name: 'archive', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers } }));
  const tools = (await client.listTools()).tools;
  assert.equal(tools.find(t => t.name === 'agora_archive_context').annotations.readOnlyHint, true);
  assert.equal(tools.find(t => t.name === 'agora_configure_archive').annotations.readOnlyHint, false);
  const result = await client.callTool({ name: 'agora_archive_context', arguments: room });
  assert.deepEqual(JSON.parse(result.content[0].text), context);
  const cli = args => JSON.parse(execFileSync(process.execPath, ['src/cli.mjs', 'archive', ...args, '--db', file], { encoding: 'utf8' }));
  assert.equal(cli(['show']).github_repo, archiveRepo);
  assert.deepEqual(cli(['target', 'source', 'update']), context);
  const command = args => JSON.parse(execFileSync(process.execPath, ['src/cli.mjs', ...args, '--db', file], { encoding: 'utf8' }));
  command(['topic', 'create', 'source', 'cli', '--title', 'CLI', '--branch', 'feat/cli', '--pr',
    'https://github.com/example/source/pull/12', '--archive-destination', 'pull_request']);
  assert.equal(cli(['target', 'source', 'cli']).target_url, 'https://github.com/example/source/pull/12');
  command(['topic', 'update', 'source', 'cli', '--branch', 'feat/next']);
  assert.equal(cli(['target', 'source', 'cli']).github_pr_url, null);
  command(['topic', 'create', 'source', 'nullable', '--title', 'Nullable', '--archive-issue', 'null',
    '--pr', 'null', '--branch', 'null', '--archive-destination', 'null']);
  assert.equal(s.getTopic('source', 'nullable').development_branch, null);
  assert.equal(cli(['configure', '--repo', 'null']).github_repo, null);
  assert.equal(cli(['configure', '--repo', archiveRepo]).github_repo, archiveRepo);
  assert.equal(s.getTopic('source', 'update').archive_issue_url, null);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM checkpoints').get().n, 0);
});

test('failed archive writes and invalid metadata roll back without fake success or lost configuration', () => {
  const s = openStore(':memory:');
  try {
    const room = setup(s);
    s.configureArchive({ github_repo: archiveRepo });
    assert.throws(() => s.configureArchive({ github_repo: 'https://github.com/example/private-minutes' }), { code: 'INVALID_INPUT' });
    assert.equal(s.getArchiveRepository(), archiveRepo);
    assert.throws(() => s.createTopic({ project_id: 'source', id: 'invalid', title: 'Invalid',
      development_branch: 'feat/update', github_pr_url: 'https://github.com/other/source/pull/11' }), { code: 'GITHUB_URL_MISMATCH' });
    assert.throws(() => s.getTopic('source', 'invalid'), { code: 'NOT_FOUND' });
    const before = s.getTopic('source', 'update');
    assert.throws(() => s.updateTopic('source', 'update', {
      archive_issue_url: 'https://github.com/example/private-minutes/issues/250',
      archive_destination: 'pull_request',
    }), { code: 'ARCHIVE_TARGET_UNBOUND' });
    assert.deepEqual(s.getTopic('source', 'update'), before);
    s.db.exec("CREATE TRIGGER fail_archive BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT,'archive fixture failure'); END");
    const url = 'https://github.com/example/private-minutes/issues/250';
    assert.throws(() => record(s, room, url), /archive fixture failure/);
    assert.equal(s.getLatestCheckpoint('source', 'update'), null);
    assert.deepEqual(s.getTopic('source', 'update'), before, 'failed checkpoint must also roll back its first archive binding');
    s.db.exec('DROP TRIGGER fail_archive');
    record(s, room, url);
    assert.equal(s.archiveContext(room).target_url, url);
    s.deleteAllProjects();
    assert.equal(s.getArchiveRepository(), archiveRepo, 'local data clearing preserves instance archive settings');
  } finally { s.close(); }
});

test('PR archival + branch switch keeps source github_issue_url editable while legacy Issue archives stay protected', () => {
  const s = openStore(':memory:');
  try {
    s.configureArchive({ github_repo: archiveRepo });
    // Case 1: Topic with no initial source Issue archives to PR, switches branch, then binds & updates source Issue.
    s.createProject({ id: 'pr-only', name: 'PR Only', github_repo: sourceRepo });
    s.createTopic({ project_id: 'pr-only', id: 't1', title: 'T1', development_branch: 'feat/v1',
      github_pr_url: 'https://github.com/example/source/pull/1', archive_destination: 'pull_request' });
    const r1 = { project_id: 'pr-only', topic_id: 't1' };
    s.postMessage({ ...r1, author_name: 'A', body_md: 'PR discussion' });
    record(s, r1, 'https://github.com/example/source/pull/1#issuecomment-10');
    s.updateTopic('pr-only', 't1', { development_branch: 'feat/v2' });
    assert.equal(s.getTopic('pr-only', 't1').github_pr_url, null);
    assert.equal(s.updateTopic('pr-only', 't1', { github_issue_url: 'https://github.com/example/source/issues/50' }).github_issue_url,
      'https://github.com/example/source/issues/50');
    assert.equal(s.updateTopic('pr-only', 't1', { github_issue_url: 'https://github.com/example/source/issues/51' }).github_issue_url,
      'https://github.com/example/source/issues/51');
    // Case 2: Legacy checkpoint pointing directly to github_issue_url (including #issuecomment) remains locked with 409.
    s.createTopic({ project_id: 'pr-only', id: 'legacy', title: 'Legacy',
      github_issue_url: 'https://github.com/example/source/issues/9' });
    const legacyMsg = s.postMessage({ project_id: 'pr-only', topic_id: 'legacy', author_name: 'A', body_md: 'Old minutes' }).message.id;
    s.db.prepare(`INSERT INTO checkpoints(project_id,topic_id,covered_through_message_id,github_url,summary_md,recorded_by,created_at)
      VALUES(?,?,?,?,?,?,?)`).run('pr-only', 'legacy', legacyMsg, 'https://github.com/example/source/issues/9#issuecomment-7', 'Legacy', 'A', Date.now());
    assert.throws(() => s.updateTopic('pr-only', 'legacy', { github_issue_url: 'https://github.com/example/source/issues/10' }),
      { code: 'CONFLICT', status: 409 });
    assert.throws(() => s.updateTopic('pr-only', 'legacy', { github_issue_url: null }), { code: 'CONFLICT', status: 409 });
    assert.equal(s.updateTopic('pr-only', 'legacy', { github_issue_url: 'https://github.com/Example/Source/issues/9/' }).github_issue_url,
      'https://github.com/example/source/issues/9');
  } finally { s.close(); }
});

test('archiveContext reports writability while preserving read-only bindings, checks source repo for Draft PR, and uses 409 for archive conflicts', async t => {
  const s = openStore(':memory:');
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    s.close();
  });
  s.configureArchive({ github_repo: archiveRepo });
  // Project without github_repo must not suggest Draft PR.
  s.createProject({ id: 'nosrc', name: 'No Source' });
  s.createTopic({ project_id: 'nosrc', id: 't', title: 'T', development_branch: 'feat/local' });
  const noSrcCtx = s.archiveContext({ project_id: 'nosrc', topic_id: 't' });
  assert.equal(noSrcCtx.writable, true);
  assert.equal(noSrcCtx.suggest_draft_pr, false);

  // Closed topic & archived project return writable=false, status=read_only, yet keep target_url & markers for historical reads.
  const room = setup(s);
  const url = 'https://github.com/example/private-minutes/issues/301#issuecomment-9';
  record(s, room, url);
  const openCtx = s.archiveContext(room);
  assert.equal(openCtx.writable, true);
  assert.equal(openCtx.status, 'ready');
  s.updateTopic(room.project_id, room.topic_id, { status: 'closed' });
  const closedCtx = s.archiveContext(room);
  assert.equal(closedCtx.writable, false);
  assert.equal(closedCtx.topic_status, 'closed');
  assert.equal(closedCtx.status, 'read_only');
  assert.equal(closedCtx.suggest_draft_pr, false);
  assert.equal(closedCtx.target_url, openCtx.target_url);
  assert.equal(closedCtx.archive_issue_url, openCtx.archive_issue_url);
  assert.equal(closedCtx.lookup_marker, openCtx.lookup_marker);
  assert.equal(closedCtx.history_lookup_marker, openCtx.history_lookup_marker);
  assert.equal(closedCtx.latest_archive_url, url);
  s.updateTopic(room.project_id, room.topic_id, { status: 'open' });
  s.updateProject(room.project_id, { status: 'archived' });
  const archivedCtx = s.archiveContext(room);
  assert.equal(archivedCtx.writable, false);
  assert.equal(archivedCtx.project_status, 'archived');
  assert.equal(archivedCtx.status, 'read_only');
  assert.equal(archivedCtx.target_url, openCtx.target_url);
  s.updateProject(room.project_id, { status: 'active' });

  // Archive CONFLICT errors return HTTP 409 via store and REST PATCH.
  s.createTopic({ project_id: 'source', id: 'other', title: 'Other' });
  assert.throws(() => s.updateTopic('source', 'update', { archive_issue_url: null }), { code: 'CONFLICT', status: 409 });
  assert.throws(() => s.updateTopic('source', 'other', { archive_issue_url: openCtx.archive_issue_url }), { code: 'CONFLICT', status: 409 });
  server = createAgoraServer(s, { tokens: ['Conflict409Fixture'] });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = { Authorization: 'Bearer Conflict409Fixture', 'Content-Type': 'application/json' };
  const rUnbind = await fetch(base + '/api/v1/projects/source/topics/update', {
    method: 'PATCH', headers, body: JSON.stringify({ archive_issue_url: null }),
  });
  assert.equal(rUnbind.status, 409);
  assert.equal((await rUnbind.json()).error, 'CONFLICT');
  const rDup = await fetch(base + '/api/v1/projects/source/topics/other', {
    method: 'PATCH', headers, body: JSON.stringify({ archive_issue_url: openCtx.archive_issue_url }),
  });
  assert.equal(rDup.status, 409);
  assert.equal((await rDup.json()).error, 'CONFLICT');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { openStore } from '../src/store.mjs';
import { createAgoraServer } from '../src/http.mjs';
import { execute } from '../src/mcp.mjs';
import { testDirectory } from './helpers/temp.mjs';

function seed(file = ':memory:') {
  const s = openStore(file);
  for (const pid of ['one', 'other']) {
    s.createProject({ id: pid, name: pid, description: 'Preserved description', github_repo: 'example/' + pid });
    s.configureArchive({ github_repo: 'example/' + pid });
    for (const tid of ['a', 'b']) {
      s.createTopic({ project_id: pid, id: tid, title: tid, context: 'Preserved context' });
      const room = { project_id: pid, topic_id: tid };
      const id = s.postMessage({ ...room, author_name: 'A', body_md: pid + tid, idempotency_key: 'original' }).message.id;
      s.recordCheckpoint({ ...room, covered_through_message_id: id, coverage: s.catchUp(room).coverage,
        github_url: 'https://github.com/example/' + pid + '/issues/' + (tid === 'a' ? 1 : 2), summary_md: 'Summary', recorded_by: 'A' });
    }
  }
  s.updateTopic('one', 'b', { status: 'closed' });
  s.updateProject('one', { status: 'archived' });
  s.oauth.registerClient({ client_id: 'kept', client_name: 'Kept OAuth' }, 'https://example.org/mcp', Date.now());
  s.oauth.issue('kept', 'https://example.org/mcp', 0, { access_token: 'fixture-access', refresh_token: 'fixture-refresh' }, ['agora'], Date.now());
  return s;
}
function contents(s) {
  return JSON.stringify(['projects', 'topics', 'messages', 'checkpoints', 'topic_resets', 'sqlite_sequence', 'oauth_clients', 'oauth_grants', 'cursor_key']
    .map(table => s.db.prepare('SELECT * FROM ' + table).all()));
}

test('local clear operations preserve metadata, OAuth, other topics and ID sequences while invalidating cleared positions', () => {
  const s = seed();
  try {
    const room = { project_id: 'one', topic_id: 'a' };
    const old = s.catchUp(room), project = s.getProject('one'), topic = s.getTopic('one', 'a');
    const other = s.catchUp({ project_id: 'other', topic_id: 'a' });
    const initial = contents(s);
    const preview = s.clearTopic('one', 'a', true);
    assert.deepEqual(preview.deleted, { projects: 0, topics: 0, messages: 1, checkpoints: 1 });
    assert.equal(contents(s), initial);
    s.clearTopic('one', 'a');
    assert.deepEqual(s.getProject('one'), project);
    assert.deepEqual(s.getTopic('one', 'a'), topic);
    assert.equal(s.getLatestCheckpoint('one', 'a'), null);
    assert.deepEqual(s.catchUp(room).messages, []);
    assert.throws(() => s.catchUp({ ...room, after_message_id: old.next_after_id }), { code: 'READ_POSITION_RESET', status: 409 });
    assert.throws(() => s.catchUp({ ...room, coverage: old.coverage }), { code: 'STALE_CURSOR' });
    assert.deepEqual(s.catchUp({ project_id: 'other', topic_id: 'a' }), other);
    const beforeProject = s.db.prepare("SELECT * FROM topics WHERE project_id='one' ORDER BY id").all();
    const cleared = s.clearProject('one');
    assert.equal(cleared.deleted.messages, 1, 'closed topics are also cleared');
    assert.deepEqual(s.db.prepare("SELECT * FROM topics WHERE project_id='one' ORDER BY id").all(), beforeProject);
    const key = s.db.prepare('SELECT * FROM cursor_key').get();
    const max = s.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='messages'").get().seq;
    const allPreview = s.deleteAllProjects(true);
    assert.equal(allPreview.deleted.projects, 2, 'archived projects are included');
    assert.equal(s.listProjects().length, 2);
    s.deleteAllProjects();
    assert.deepEqual(s.listProjects(), []);
    for (const table of ['topics', 'messages', 'checkpoints', 'topic_resets']) assert.equal(s.db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0);
    assert.deepEqual(s.db.prepare('SELECT * FROM cursor_key').get(), key);
    assert.ok(s.oauth.hasAccess('fixture-access', 'https://example.org/mcp', Date.now()));
    s.createProject({ id: 'one', name: 'One' });
    s.createTopic({ project_id: 'one', id: 'a', title: 'A' });
    assert.ok(s.postMessage({ ...room, author_name: 'A', body_md: 'new' }).message.id > max);
  } finally { s.close(); }
});

test('a failed clear rolls back messages, checkpoints and reset positions as one transaction', () => {
  const s = seed();
  try {
    const before = contents(s);
    s.db.exec("CREATE TRIGGER fail_clear BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT,'injected delete failure'); END");
    assert.throws(() => s.clearProject('one'), /injected delete failure/);
    assert.equal(contents(s), before);
    assert.throws(() => s.deleteAllProjects(), /injected delete failure/);
    assert.equal(contents(s), before);
  } finally { s.close(); }
});

test('clear CLI validates exact confirmations, previews targets, supports all scopes and never exposes remote clearing', async t => {
  const dir = testDirectory('clear-cli-'), file = join(dir, 'agora.sqlite');
  const s = seed(file);
  let server;
  t.after(async () => { if (server) await new Promise(resolve => server.close(resolve)); s.close(); rmSync(dir, { recursive: true, force: true }); });
  const cli = args => spawnSync(process.execPath, ['src/cli.mjs', ...args, '--db', file], { encoding: 'utf8' });
  const before = contents(s);
  for (const args of [['topic', 'clear', 'one', 'a'], ['topic', 'clear', 'one', 'a', '--confirm', 'one/b'],
    ['project', 'clear', 'one', '--confirm', 'ONE'], ['clear-all', '--confirm', 'delete-all'],
    ['delete-all-projects', '--confirm', 'DELETE-ALL', '--dry-run', 'false'],
    ['delete-all-projects', '--confirm', 'DELETE-ALL', '--dry-run']]) {
    assert.notEqual(cli(args).status, 0, args.join(' '));
    assert.equal(contents(s), before);
  }
  const preview = cli(['topic', 'clear', 'one', 'a', '--dry-run']);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).database_path, file);
  assert.equal(contents(s), before);
  assert.equal(cli(['topic', 'clear', 'one', 'a', '--confirm', 'one/a']).status, 0);
  assert.equal(cli(['project', 'clear', 'one', '--confirm', 'one']).status, 0);
  server = createAgoraServer(s, { tokens: ['ClearFixture902'] });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = { Authorization: 'Bearer ClearFixture902', 'Content-Type': 'application/json' };
  assert.equal((await fetch(base + '/api/v1/projects/one/topics/a/clear', { method: 'POST', headers, body: '{}' })).status, 404);
  assert.equal((await fetch(base + '/api/v1/projects/one', { method: 'DELETE', headers })).status, 405);
  assert.throws(() => execute(s, 'clear_topic', { project_id: 'one', topic_id: 'a' }), { code: 'UNKNOWN_TOOL' });
  assert.equal(cli(['clear-all', '--dry-run']).status, 0);
  const all = cli(['delete-all-projects', '--confirm', 'DELETE-ALL']);
  assert.equal(all.status, 0, all.stderr);
  assert.equal(JSON.parse(all.stdout).deleted.projects, 2);
  assert.equal(s.oauth.listClients().length, 1);
});

test('cleanup rejects missing or invalid databases and previews old schemas without initializing or migrating them', () => {
  const dir = testDirectory('clear-readonly-'), file = join(dir, 'old.sqlite');
  let s;
  try {
    const missing = join(dir, 'wrong', 'missing.sqlite');
    const cli = (path, args) => spawnSync(process.execPath, ['src/cli.mjs', ...args, '--db', path], { encoding: 'utf8' });
    for (const args of [['delete-all-projects', '--dry-run'], ['delete-all-projects', '--confirm', 'DELETE-ALL']]) {
      assert.notEqual(cli(missing, args).status, 0);
      assert.equal(existsSync(missing), false);
      assert.equal(existsSync(join(dir, 'wrong')), false);
    }
    const invalid = join(dir, 'invalid.sqlite');
    writeFileSync(invalid, 'not an SQLite database');
    assert.notEqual(cli(invalid, ['delete-all-projects', '--dry-run']).status, 0);
    assert.equal(readFileSync(invalid, 'utf8'), 'not an SQLite database');
    s = seed(file);
    s.db.exec('DROP TABLE oauth_grants; DROP TABLE oauth_clients; DROP TABLE topic_resets');
    s.close(); s = undefined;
    const before = readFileSync(file);
    const preview = cli(file, ['project', 'clear', 'one', '--dry-run']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout).deleted, { projects: 0, topics: 0, messages: 2, checkpoints: 2 });
    assert.deepEqual(readFileSync(file), before);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
      assert.ok(!tables.includes('oauth_clients') && !tables.includes('topic_resets'));
    } finally { db.close(); }
  } finally { s?.close(); rmSync(dir, { recursive: true, force: true }); }
});

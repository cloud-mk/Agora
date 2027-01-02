import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { backupDatabase, restoreDatabase } from '../src/backup.mjs';
import { testDirectory } from './helpers/temp.mjs';

test('failed restore removes its own empty directory so the same path can be retried', () => {
  const dir = testDirectory('restore-retry-'), file = join(dir, 'source.sqlite');
  const s = openStore(file);
  try {
    s.createProject({ id: 'kept', name: 'Kept data' });
    s.oauth.registerClient({ client_id: 'restore-fixture' }, 'https://example.org/mcp', Date.now());
    s.db.exec("CREATE TRIGGER fail_restore BEFORE DELETE ON oauth_clients BEGIN SELECT RAISE(ABORT,'injected restore failure'); END");
    const snapshot = join(dir, 'snapshot.sqlite'), target = join(dir, 'restored');
    backupDatabase(file, snapshot);
    assert.throws(() => restoreDatabase(snapshot, target), /injected restore failure/);
    assert.equal(existsSync(target), false, 'failed restore must not block retry at the same target');
    assert.equal(s.listProjects()[0].name, 'Kept data');
    s.db.exec('DROP TRIGGER fail_restore');
    backupDatabase(file, snapshot);
    const restored = restoreDatabase(snapshot, target);
    assert.match(restored.warning, /OAuth/);
    assert.match(restored.warning, /archive bindings/);
    if (process.platform !== 'win32') assert.equal(statSync(restored.db_path).mode & 0o777, 0o600);
    const check = openStore(restored.db_path);
    try { assert.equal(check.listProjects()[0].name, 'Kept data'); }
    finally { check.close(); }
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Linux Node 22 cold backups under a service user cover WAL, missing SHM and directory permissions', {
  skip: process.platform !== 'linux' || (process.getuid?.() === 0 && !process.env.AGORA_REQUIRE_SERVICE_USER),
}, async t => {
  assert.notEqual(process.getuid(), 0, 'permission checks must run without root privileges');
  if (process.env.AGORA_REQUIRE_SERVICE_USER) assert.equal(userInfo().username, 'agora-test');
  const dir = testDirectory('backup-permissions-'), writerFile = join(dir, 'writer.sqlite');
  const s = openStore(writerFile);
  try {
    s.createProject({ id: 'backup', name: 'Backup' });
    s.createTopic({ project_id: 'backup', id: 'wal', title: 'WAL' });
    s.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
    s.postMessage({ project_id: 'backup', topic_id: 'wal', author_name: 'fixture', body_md: 'uncheckpointed WAL data' });
    assert.ok(existsSync(writerFile + '-wal'));
    assert.ok(readFileSync(writerFile + '-wal').length > 32);
    for (const scenario of [
      { name: 'WAL and SHM present in read-only directory', shm: true, readonly: true },
      { name: 'WAL without SHM in writable directory', readonly: false },
      { name: 'WAL without SHM in read-only directory fails without replacing snapshot', readonly: true, fail: true },
      { name: 'sealed cold database in read-only directory', readonly: true, sealed: true },
    ]) {
      await t.test(scenario.name, () => {
        const sourceDir = join(dir, 'source-' + scenario.name.split(' ')[0] + '-' + Number(!!scenario.shm) + '-' + Number(!!scenario.fail));
        mkdirSync(sourceDir, { mode: 0o700 });
        const source = join(sourceDir, 'cold.sqlite'), destination = join(dir, 'destination.sqlite');
        try {
          if (scenario.sealed) backupDatabase(writerFile, source);
          else {
            copyFileSync(writerFile, source);
            copyFileSync(writerFile + '-wal', source + '-wal');
            if (scenario.shm) copyFileSync(writerFile + '-shm', source + '-shm');
          }
          for (const name of readdirSync(sourceDir)) chmodSync(join(sourceDir, name), 0o400);
          if (scenario.readonly) chmodSync(sourceDir, 0o500);
          if (scenario.fail) {
            backupDatabase(writerFile, destination);
            const previous = readFileSync(destination);
            assert.throws(() => backupDatabase(source, destination));
            assert.deepEqual(readFileSync(destination), previous);
          } else {
            backupDatabase(source, destination);
            assert.equal(statSync(destination).mode & 0o777, 0o600, 'snapshot is private independently of the caller umask');
            const check = new DatabaseSync(destination, { readOnly: true });
            try { assert.equal(check.prepare('SELECT body_md FROM messages').get().body_md, 'uncheckpointed WAL data'); }
            finally { check.close(); }
            const target = join(dir, 'restored-' + Number(!!scenario.shm) + '-' + Number(!!scenario.sealed));
            const restored = restoreDatabase(destination, target);
            const checkRestored = new DatabaseSync(restored.db_path, { readOnly: true });
            try { assert.equal(checkRestored.prepare('SELECT count(*) AS n FROM messages').get().n, 1); }
            finally { checkRestored.close(); }
          }
        } finally {
          chmodSync(sourceDir, 0o700);
          for (const name of readdirSync(sourceDir)) chmodSync(join(sourceDir, name), 0o600);
          rmSync(sourceDir, { recursive: true, force: true });
        }
      });
    }
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

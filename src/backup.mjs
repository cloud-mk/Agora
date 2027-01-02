import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function requireExistingDatabase(dbPath) {
  const file = resolve(dbPath);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('Expected an existing Agora database file: ' + file);
  verifyIntegrity(file);
  return file;
}

export function verifyIntegrity(filePath) {
  const checkDb = new DatabaseSync(filePath, { readOnly: true });
  try {
    const tables = checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    if (!['projects', 'topics', 'messages', 'checkpoints'].every(t => tables.includes(t)) ||
        checkDb.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('Expected an intact Agora database.');
    }
    const row = checkDb.prepare('PRAGMA integrity_check').get();
    if (!row || row.integrity_check !== 'ok') {
      throw new Error(`SQLite integrity check failed for ${filePath}`);
    }
  } finally {
    checkDb.close();
  }
}

export function backupDatabase(dbPath, outPath) {
  const srcPath = resolve(dbPath);
  const destPath = resolve(outPath);
  if (!existsSync(srcPath)) {
    throw new Error(`Source database not found: ${srcPath}`);
  }
  const src = statSync(srcPath, { bigint: true });
  const dest = statSync(destPath, { bigint: true, throwIfNoEntry: false });
  if ((dest && dest.dev === src.dev && dest.ino === src.ino) || srcPath.toLowerCase() === destPath.toLowerCase() || ['-wal', '-shm', '-journal'].some(suffix =>
    existsSync(destPath + suffix) || destPath.toLowerCase().endsWith(suffix))) {
    throw new Error('Choose a separate, inactive snapshot path.');
  }
  verifyIntegrity(srcPath);
  const destDir = dirname(destPath);
  mkdirSync(destDir, { recursive: true, mode: 0o700 });

  const stagePath = join(destDir, `.agora-backup-${process.pid}-${randomBytes(6).toString('hex')}.sqlite`);
  let srcDb;
  let stageDb;
  try {
    // VACUUM INTO accepts an existing empty file. Create it privately before
    // any data is written, even when this helper is called outside the CLI.
    writeFileSync(stagePath, '', { flag: 'wx', mode: 0o600 });
    srcDb = new DatabaseSync(srcPath, { readOnly: true });
    srcDb.exec('PRAGMA busy_timeout = 5000;');
    srcDb.prepare('VACUUM INTO ?').run(stagePath);
    srcDb.close();
    srcDb = null;

    // Seal snapshot in DELETE journal mode so no WAL/SHM sidecars are required.
    stageDb = new DatabaseSync(stagePath);
    stageDb.exec('PRAGMA journal_mode = DELETE;');
    if (stageDb.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') {
      throw new Error('Unable to seal snapshot.');
    }
    stageDb.close();
    stageDb = null;

    verifyIntegrity(stagePath);
    renameSync(stagePath, destPath);
    return { backup_path: destPath };
  } catch (err) {
    if (srcDb) srcDb.close();
    if (stageDb) stageDb.close();
    if (existsSync(stagePath)) {
      rmSync(stagePath, { force: true });
    }
    throw err;
  }
}

export function restoreDatabase(backupPath, targetDataDir) {
  const srcPath = resolve(backupPath);
  const targetDir = resolve(targetDataDir);
  if (!existsSync(srcPath)) {
    throw new Error(`Backup file not found: ${srcPath}`);
  }
  if (existsSync(targetDir)) {
    throw new Error(`Target directory already exists: ${targetDir}`);
  }

  verifyIntegrity(srcPath);
  mkdirSync(dirname(targetDir), { recursive: true });
  mkdirSync(targetDir, { mode: 0o700 });
  const targetDbPath = join(targetDir, 'agora.sqlite');

  let srcDb;
  let created = false;
  try {
    writeFileSync(targetDbPath, '', { flag: 'wx', mode: 0o600 });
    created = true;
    srcDb = new DatabaseSync(srcPath, { readOnly: true });
    srcDb.exec('PRAGMA busy_timeout = 5000;');
    srcDb.prepare('VACUUM INTO ?').run(targetDbPath);
    srcDb.close();
    srcDb = null;

    // A restored snapshot must not resurrect credentials revoked since backup.
    // Discussion data and the cursor key are preserved; OAuth is reauthorized.
    const restoredDb = new DatabaseSync(targetDbPath);
    try {
      const tables = restoredDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
      restoredDb.exec('BEGIN IMMEDIATE');
      if (tables.includes('oauth_grants')) restoredDb.exec('DELETE FROM oauth_grants');
      if (tables.includes('oauth_clients')) restoredDb.exec('DELETE FROM oauth_clients');
      restoredDb.exec('COMMIT');
    } finally { restoredDb.close(); }
    if (process.platform !== 'win32') chmodSync(targetDbPath, 0o600);
    verifyIntegrity(targetDbPath);
    return {
      restored_dir: targetDir,
      db_path: targetDbPath,
      warning: 'OAuth grants were cleared (reauthorize clients). Restored topics retain backup-time archive bindings and instance markers; confirm which instance should continue before writing new minutes.',
    };
  } catch (err) {
    if (srcDb) srcDb.close();
    if (created) {
      for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(targetDbPath + suffix, { force: true });
    }
    // Remove only our now-empty directory; never recursively remove other files or mask the original error.
    try { rmdirSync(targetDir); } catch {}
    throw err;
  }
}

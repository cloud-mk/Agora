import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function verifyIntegrity(filePath) {
  const checkDb = new DatabaseSync(filePath, { readOnly: true });
  try {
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
  const destDir = dirname(destPath);
  mkdirSync(destDir, { recursive: true });

  const stagePath = join(destDir, `.agora-backup-${process.pid}-${randomBytes(6).toString('hex')}.sqlite`);
  let srcDb;
  let stageDb;
  try {
    srcDb = new DatabaseSync(srcPath, { readOnly: true });
    srcDb.exec('PRAGMA busy_timeout = 5000;');
    srcDb.prepare('VACUUM INTO ?').run(stagePath);
    srcDb.close();
    srcDb = null;

    // Seal snapshot in DELETE journal mode so no WAL/SHM sidecars are required.
    stageDb = new DatabaseSync(stagePath);
    stageDb.exec('PRAGMA journal_mode = DELETE;');
    const row = stageDb.prepare('PRAGMA integrity_check').get();
    if (!row || row.integrity_check !== 'ok') {
      throw new Error('Snapshot integrity check failed.');
    }
    stageDb.close();
    stageDb = null;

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
  mkdirSync(targetDir, { recursive: true });
  const targetDbPath = join(targetDir, 'agora.sqlite');

  let srcDb;
  try {
    srcDb = new DatabaseSync(srcPath, { readOnly: true });
    srcDb.exec('PRAGMA busy_timeout = 5000;');
    srcDb.prepare('VACUUM INTO ?').run(targetDbPath);
    srcDb.close();
    srcDb = null;

    verifyIntegrity(targetDbPath);
    return { restored_dir: targetDir, db_path: targetDbPath };
  } catch (err) {
    if (srcDb) srcDb.close();
    rmSync(targetDir, { recursive: true, force: true });
    throw err;
  }
}

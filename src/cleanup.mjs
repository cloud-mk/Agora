import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { verifyIntegrity } from './backup.mjs';

export function requireCleanupDatabase(dbPath) {
  const file = resolve(dbPath);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Cleanup requires an existing Agora database file: ' + file);
  }
  verifyIntegrity(file);
  return file;
}

export function describeCleanup(db, dbPath, projectId, topicId, dryRun = true) {
  for (const id of [projectId, topicId]) {
    if (id !== undefined && (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id))) throw new Error('Invalid project/topic ID.');
  }
  if (projectId !== undefined && !db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new Error('Project not found: ' + projectId);
  if (topicId !== undefined && !db.prepare('SELECT 1 FROM topics WHERE project_id=? AND id=?').get(projectId, topicId)) throw new Error('Topic not found: ' + projectId + '/' + topicId);
  const where = topicId !== undefined ? ' WHERE project_id=? AND topic_id=?' : projectId !== undefined ? ' WHERE project_id=?' : '';
  const args = topicId !== undefined ? [projectId, topicId] : projectId !== undefined ? [projectId] : [];
  const topics = projectId === undefined ? db.prepare('SELECT count(*) AS n FROM topics').get().n
    : topicId === undefined ? db.prepare('SELECT count(*) AS n FROM topics WHERE project_id=?').get(projectId).n : 1;
  const projects = projectId === undefined ? db.prepare('SELECT count(*) AS n FROM projects').get().n : 1;
  return {
    operation: topicId !== undefined ? 'topic clear' : projectId !== undefined ? 'project clear' : 'delete-all-projects',
    database_path: dbPath === ':memory:' ? dbPath : resolve(dbPath), dry_run: dryRun,
    ...(projectId === undefined ? {} : { project_id: projectId }), ...(topicId === undefined ? {} : { topic_id: topicId }),
    affected: { projects, topics },
    deleted: { projects: projectId === undefined ? projects : 0, topics: projectId === undefined ? topics : 0,
      messages: db.prepare('SELECT count(*) AS n FROM messages' + where).get(...args).n,
      checkpoints: db.prepare('SELECT count(*) AS n FROM checkpoints' + where).get(...args).n },
    retained: ['database schema', 'OAuth authorization', 'system configuration', 'GitHub archives', 'message ID sequence',
      ...(projectId === undefined ? [] : ['project/topic metadata and GitHub bindings', 'other projects/topics'])],
  };
}

export function previewCleanup(dbPath, projectId, topicId) {
  const file = requireCleanupDatabase(dbPath);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    const result = describeCleanup(db, file, projectId, topicId);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

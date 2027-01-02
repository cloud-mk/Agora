import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomBytes } from 'node:crypto';
import { openOAuthStore } from './oauth.mjs';
import { describeCleanup } from './cleanup.mjs';

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const COMPACT_PREVIEW_CHARS = 400;
const DEFAULT_BYTE_BUDGET = 32768;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_READ_IDS = 20;
const MAX_BACKGROUND_BYTES = 4096;

export class AgoraError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'AgoraError';
    this.code = code;
    this.status = status;
  }
}

function nowMs() {
  return Date.now();
}

function validateSlug(value, label) {
  if (typeof value !== 'string' || !SLUG_RE.test(value)) {
    throw new AgoraError(
      'INVALID_ID',
      `${label} must match /^[a-z0-9][a-z0-9._-]{0,63}$/.`,
      400,
    );
  }
  return value;
}

function validateNonEmptyString(value, label, maxLen = 200) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AgoraError('INVALID_INPUT', `${label} must be a non-empty string.`, 400);
  }
  if (value.length > maxLen) {
    throw new AgoraError('INVALID_INPUT', `${label} exceeds max length ${maxLen}.`, 400);
  }
  return value.trim();
}

function validateBackground(value, label) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_BACKGROUND_BYTES) {
    throw new AgoraError('INVALID_INPUT', label + ' must be a string of at most 4096 UTF-8 bytes. Put longer material in messages.');
  }
  return value;
}

function normalizeOptionalString(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new AgoraError('INVALID_INPUT', 'Expected string or null.', 400);
  }
  return value;
}

function validateGithubRepo(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value.trim())) {
    throw new AgoraError('INVALID_INPUT', 'github_repo must be "owner/repo" or null.', 400);
  }
  if (value.trim().split('/').some(part => part === '.' || part === '..')) {
    throw new AgoraError('INVALID_INPUT', 'GitHub owner and repository cannot be dot segments.');
  }
  return value.trim();
}

function githubTarget(value, { repository, kind, binding = false } = {}) {
  const fail = () => {
    throw new AgoraError('GITHUB_URL_MISMATCH', 'Expected a GitHub Issue or PR matching the bound repository and archive target.');
  };
  if (typeof value !== 'string' ||
      value.split('/').some(part => /^(?:\.|%2e){1,2}$/i.test(part))) fail();
  let url;
  try { url = new URL(value); } catch { fail(); }
  if (url.origin !== 'https://github.com' || url.username || url.password || url.search ||
      /[\\\s]/.test(value) || !/^https:\/\/github\.com\//i.test(value)) fail();
  const parts = /^\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/(issues|pull)\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (!parts || parts[1].split('/').some(p => p === '.' || p === '..')) fail();
  const type = parts[2] === 'issues' ? 'private_issue' : 'pull_request';
  if ((repository && parts[1].toLowerCase() !== repository.toLowerCase()) || (kind && type !== kind)) fail();
  if (url.hash && (binding || !/^#issuecomment-[1-9]\d*$/.test(url.hash))) fail();
  const base = 'https://github.com/' + parts[1].toLowerCase() + '/' + parts[2] + '/' + parts[3];
  return { url: base + url.hash, base, repository: parts[1].toLowerCase(), kind: type, comment: !!url.hash };
}

function githubIssue(value, project, binding = false) {
  if (binding && (value == null || value === '')) return null;
  if (!project.github_repo) throw new AgoraError('GITHUB_URL_MISMATCH', 'Expected an Issue in the bound repository.');
  return githubTarget(value, { repository: project.github_repo, kind: 'private_issue', binding }).url;
}

function parseReplyToIds(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function formatMessageRow(row, compact = false) {
  const fullBytes = Buffer.byteLength(row.body_md, 'utf8');
  const base = {
    id: row.id,
    project_id: row.project_id,
    topic_id: row.topic_id,
    author_name: row.author_name,
    client_hint: row.client_hint,
    reply_to_ids: parseReplyToIds(row.reply_to_ids),
    created_at: row.created_at,
  };
  if (compact && row.body_md.length > COMPACT_PREVIEW_CHARS) {
    return {
      ...base,
      body_md: row.body_md.slice(0, COMPACT_PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/, ''),
      truncated: true,
      full_bytes: fullBytes,
    };
  }
  return {
    ...base,
    body_md: row.body_md,
    truncated: false,
    full_bytes: fullBytes,
  };
}

function formatMessageReceipt(row) {
  return {
    id: row.id,
    project_id: row.project_id,
    topic_id: row.topic_id,
    author_name: row.author_name,
    client_hint: row.client_hint,
    reply_to_ids: parseReplyToIds(row.reply_to_ids),
    body_bytes: Buffer.byteLength(row.body_md, 'utf8'),
    created_at: row.created_at,
  };
}

function formatCheckpointReceipt(row) {
  return {
    id: row.id,
    project_id: row.project_id,
    topic_id: row.topic_id,
    covered_through_message_id: row.covered_through_message_id,
    github_url: row.github_url,
    summary_bytes: Buffer.byteLength(row.summary_md, 'utf8'),
    recorded_by: row.recorded_by,
    created_at: row.created_at,
  };
}

function formatCheckpointRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    project_id: row.project_id,
    topic_id: row.topic_id,
    covered_through_message_id: row.covered_through_message_id,
    github_url: row.github_url,
    summary_md: row.summary_md,
    recorded_by: row.recorded_by,
    created_at: row.created_at,
  };
}

function writable(project, topic) {
  if (project.status !== 'active' || (topic && topic.status !== 'open')) {
    throw new AgoraError('READ_ONLY', 'Reopen the project/topic before writing.', 409);
  }
}

export function openStore(dbPath) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:' && process.platform !== 'win32') chmodSync(dbPath, 0o600);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      github_repo TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS topics (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      context TEXT NOT NULL DEFAULT '',
      github_issue_url TEXT,
      archive_issue_url TEXT,
      github_pr_url TEXT,
      development_branch TEXT,
      archive_destination TEXT,
      archive_instance_id TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );

    CREATE TABLE IF NOT EXISTS messages (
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

    CREATE INDEX IF NOT EXISTS idx_messages_topic_id
      ON messages(project_id, topic_id, id);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_idempotency
      ON messages(project_id, topic_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS checkpoints (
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

    CREATE INDEX IF NOT EXISTS idx_checkpoints_topic
      ON checkpoints(project_id, topic_id, id DESC);

    CREATE TABLE IF NOT EXISTS topic_resets (
      project_id TEXT NOT NULL, topic_id TEXT NOT NULL,
      generation INTEGER NOT NULL, through_id INTEGER NOT NULL,
      PRIMARY KEY(project_id, topic_id),
      FOREIGN KEY(project_id, topic_id) REFERENCES topics(project_id, id) ON DELETE CASCADE
    );

    -- Also protect existing databases where the original table had no composite message FK.
    CREATE TRIGGER IF NOT EXISTS checkpoint_target BEFORE INSERT ON checkpoints
    WHEN NOT EXISTS (SELECT 1 FROM messages WHERE project_id = NEW.project_id
      AND topic_id = NEW.topic_id AND id = NEW.covered_through_message_id)
      OR NEW.covered_through_message_id < (SELECT covered_through_message_id FROM checkpoints
        WHERE project_id = NEW.project_id AND topic_id = NEW.topic_id ORDER BY id DESC LIMIT 1)
    BEGIN SELECT RAISE(ABORT, 'invalid checkpoint position'); END;

    CREATE TRIGGER IF NOT EXISTS reply_target BEFORE INSERT ON messages
    WHEN EXISTS (SELECT 1 FROM json_each(NEW.reply_to_ids) r WHERE r.type != 'integer'
      OR NOT EXISTS (SELECT 1 FROM messages m WHERE m.project_id = NEW.project_id
        AND m.topic_id = NEW.topic_id AND m.id = r.value))
    BEGIN SELECT RAISE(ABORT, 'invalid reply target'); END;

    CREATE TABLE IF NOT EXISTS cursor_key (id INTEGER PRIMARY KEY CHECK(id=1), value BLOB NOT NULL);
    INSERT OR IGNORE INTO cursor_key VALUES (1, randomblob(32));
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = new Set(db.prepare('PRAGMA table_info(topics)').all().map(c => c.name));
    for (const name of ['archive_issue_url', 'github_pr_url', 'development_branch', 'archive_destination', 'archive_instance_id']) {
      if (!columns.has(name)) db.exec(`ALTER TABLE topics ADD COLUMN ${name} TEXT`);
    }
    db.exec('UPDATE topics SET archive_instance_id=lower(hex(randomblob(16))) WHERE archive_instance_id IS NULL');
    db.exec(`CREATE TABLE IF NOT EXISTS archive_settings (id INTEGER PRIMARY KEY CHECK(id=1), github_repo TEXT);
      INSERT OR IGNORE INTO archive_settings(id,github_repo) VALUES(1,NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_topic_archive_issue ON topics(archive_issue_url) WHERE archive_issue_url IS NOT NULL;`);
    db.exec('COMMIT');
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }

  const oauth = openOAuthStore(db);

  // A cursor proves contiguous delivery, never human comprehension or authorization.
  // It survives server restarts without per-client read state.
  const key = db.prepare('SELECT value FROM cursor_key WHERE id=1').get().value;
  function cursor(pid, tid, checkpoint, position) {
    const payload = [pid, tid, checkpoint?.id ?? 0, position];
    const reset = db.prepare('SELECT generation FROM topic_resets WHERE project_id=? AND topic_id=?').get(pid, tid);
    if (reset) payload.push(reset.generation);
    const tag = createHmac('sha256', key)
      .update(JSON.stringify(payload)).digest('base64url').slice(0, 22);
    return position + '.' + tag;
  }

  function atomic(fn, write = true) {
    return (...args) => {
      if (write && args.some(arg => arg && typeof arg === 'object' && Object.values(arg).some(value =>
        typeof value === 'string' && (!value.isWellFormed() || value.includes('\0'))))) {
        throw new AgoraError('INVALID_INPUT', 'Use valid Unicode without NUL characters.');
      }
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      try {
        const result = fn(...args);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    };
  }

  function getProject(projectId) {
    validateSlug(projectId, 'project_id');
    const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
    if (!row) {
      throw new AgoraError('NOT_FOUND', `Project "${projectId}" not found.`, 404);
    }
    return row;
  }

  function listProjects({ status, projectId } = {}) {
    const conds = [];
    const args = [];
    if (projectId !== undefined) {
      validateSlug(projectId, 'project_id');
      conds.push('p.id = ?');
      args.push(projectId);
    }
    if (status !== undefined) {
      if (status !== 'active' && status !== 'archived') {
        throw new AgoraError('INVALID_INPUT', 'status must be "active" or "archived".', 400);
      }
      conds.push('p.status = ?');
      args.push(status);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT p.id, p.name, p.github_repo, p.status, p.updated_at,
                (SELECT COUNT(*) FROM topics t WHERE t.project_id = p.id) AS topic_count
         FROM projects p
         ${where}
         ORDER BY p.updated_at DESC, p.id ASC`,
      )
      .all(...args);
    return rows;
  }

  function createProject({ id, name, description = '', github_repo = null }) {
    validateSlug(id, 'id');
    const cleanName = validateNonEmptyString(name, 'name', 200);
    validateBackground(description, 'description');
    const repo = validateGithubRepo(github_repo);
    const exists = db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id);
    if (exists) {
      throw new AgoraError('CONFLICT', `Project "${id}" already exists.`, 409);
    }
    const ts = nowMs();
    db.prepare(
      `INSERT INTO projects (id, name, description, github_repo, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    ).run(id, cleanName, description, repo ?? null, ts, ts);
    return getProject(id);
  }

  function updateProject(projectId, { name, description, github_repo, status } = {}) {
    getProject(projectId);
    const sets = [];
    const args = [];
    if (name !== undefined) {
      sets.push('name = ?');
      args.push(validateNonEmptyString(name, 'name', 200));
    }
    if (description !== undefined) {
      sets.push('description = ?');
      args.push(validateBackground(description, 'description'));
    }
    if (github_repo !== undefined) {
      sets.push('github_repo = ?');
      const repo = validateGithubRepo(github_repo);
      if (repo?.toLowerCase() !== getProject(projectId).github_repo?.toLowerCase()) {
        const conflicts = db.prepare('SELECT id, github_issue_url, github_pr_url FROM topics WHERE project_id=? AND (github_issue_url IS NOT NULL OR github_pr_url IS NOT NULL) ORDER BY id').all(projectId);
        if (conflicts.length) {
          const targets = conflicts.map(t => `${projectId}/${t.id}: ${[t.github_issue_url, t.github_pr_url].filter(Boolean).join(', ')}`).join('; ');
          throw new AgoraError('CONFLICT', `Project already has bound issues (${targets}). Keep the repository or unbind these topics first.`, 409);
        }
      }
      args.push(repo);
    }
    if (status !== undefined) {
      if (status !== 'active' && status !== 'archived') {
        throw new AgoraError('INVALID_INPUT', 'status must be "active" or "archived".', 400);
      }
      sets.push('status = ?');
      args.push(status);
    }
    if (sets.length === 0) {
      throw new AgoraError('INVALID_INPUT', 'No updatable fields provided.', 400);
    }
    sets.push('updated_at = ?');
    args.push(nowMs(), projectId);
    db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...args);
    return getProject(projectId);
  }

  function deleteProject(projectId) {
    getProject(projectId);
    const result = db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    return { deleted: result.changes > 0, project_id: projectId };
  }

  function getTopic(projectId, topicId) {
    validateSlug(projectId, 'project_id');
    validateSlug(topicId, 'topic_id');
    const row = db
      .prepare('SELECT * FROM topics WHERE project_id = ? AND id = ?')
      .get(projectId, topicId);
    if (!row) {
      throw new AgoraError(
        'NOT_FOUND',
        `Topic "${topicId}" not found in project "${projectId}".`,
        404,
      );
    }
    return row;
  }

  function listTopics(projectId, { status } = {}) {
    getProject(projectId);
    const conds = ['t.project_id = ?'];
    const args = [projectId];
    if (status !== undefined) {
      if (status !== 'open' && status !== 'closed') {
        throw new AgoraError('INVALID_INPUT', 'status must be "open" or "closed".', 400);
      }
      conds.push('t.status = ?');
      args.push(status);
    }
    const rows = db
      .prepare(
        `SELECT t.project_id, t.id, t.title, t.github_issue_url, t.archive_issue_url, t.github_pr_url,
                t.development_branch, t.archive_destination, t.status, t.created_at, t.updated_at,
                (SELECT c.id FROM checkpoints c
                 WHERE c.project_id = t.project_id AND c.topic_id = t.id
                 ORDER BY c.id DESC LIMIT 1) AS latest_checkpoint_id,
                (SELECT c.covered_through_message_id FROM checkpoints c
                 WHERE c.project_id = t.project_id AND c.topic_id = t.id
                 ORDER BY c.id DESC LIMIT 1) AS covered_through_message_id,
                (SELECT COUNT(*) FROM messages m
                 WHERE m.project_id = t.project_id AND m.topic_id = t.id) AS total_message_count,
                (SELECT COUNT(*) FROM messages m
                 WHERE m.project_id = t.project_id AND m.topic_id = t.id
                   AND m.id > COALESCE(
                     (SELECT c2.covered_through_message_id FROM checkpoints c2
                      WHERE c2.project_id = t.project_id AND c2.topic_id = t.id
                      ORDER BY c2.id DESC LIMIT 1), 0
                   )) AS unarchived_message_count
         FROM topics t
         WHERE ${conds.join(' AND ')}
         ORDER BY t.updated_at DESC, t.id ASC`,
      )
      .all(...args);
    return rows;
  }

  function createTopic({ project_id, id, title, context = '', github_issue_url = null, ...archiveFields }) {
    const project = getProject(project_id);
    writable(project);
    validateSlug(id, 'id');
    const cleanTitle = validateNonEmptyString(title, 'title', 200);
    validateBackground(context, 'context');
    const issueUrl = githubIssue(github_issue_url, project, true);
    const exists = db
      .prepare('SELECT 1 FROM topics WHERE project_id = ? AND id = ?')
      .get(project_id, id);
    if (exists) {
      throw new AgoraError(
        'CONFLICT',
        `Topic "${id}" already exists in project "${project_id}".`,
        409,
      );
    }
    const ts = nowMs();
    db.prepare(
      `INSERT INTO topics (project_id, id, title, context, github_issue_url, archive_instance_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    ).run(project_id, id, cleanTitle, context, issueUrl ?? null, randomBytes(16).toString('hex'), ts, ts);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(ts, project_id);
    if (Object.values(archiveFields).some(value => value !== undefined)) updateTopic(project_id, id, archiveFields);
    return getTopic(project_id, id);
  }

  function updateTopic(projectId, topicId, { title, context, github_issue_url, status,
    archive_issue_url, github_pr_url, development_branch, archive_destination } = {}) {
    const topic = getTopic(projectId, topicId), project = getProject(projectId);
    const sets = [];
    const args = [];
    if (title !== undefined) {
      sets.push('title = ?');
      args.push(validateNonEmptyString(title, 'title', 200));
    }
    if (context !== undefined) {
      sets.push('context = ?');
      args.push(validateBackground(context, 'context'));
    }
    if (github_issue_url !== undefined) {
      sets.push('github_issue_url = ?');
      const issue = githubIssue(github_issue_url, project, true);
      const currentIssue = githubIssue(topic.github_issue_url, project, true);
      if (currentIssue && issue !== currentIssue && db.prepare(`SELECT 1 FROM checkpoints
        WHERE project_id=? AND topic_id=? AND (github_url=? OR instr(github_url,? || '#')=1) LIMIT 1`)
        .get(projectId, topicId, currentIssue, currentIssue)) {
        throw new AgoraError('CONFLICT', 'Keep the archived issue or create a new topic.', 409);
      }
      args.push(issue);
    }
    const archive = {};
    const nextArchiveValue = key => Object.hasOwn(archive, key) ? archive[key] : topic[key];
    if (development_branch !== undefined) {
      const branch = normalizeOptionalString(development_branch);
      archive.development_branch = branch === null ? null : validateNonEmptyString(branch, 'development_branch', 200);
      if (archive.development_branch !== topic.development_branch && github_pr_url === undefined) archive.github_pr_url = null;
    }
    if (github_pr_url !== undefined) {
      const value = normalizeOptionalString(github_pr_url);
      if (value !== null && !project.github_repo) throw new AgoraError('GITHUB_URL_MISMATCH', 'Bind the source repository before its PR.');
      archive.github_pr_url = value === null ? null : githubTarget(value, { repository: project.github_repo, kind: 'pull_request', binding: true }).base;
      if (archive.github_pr_url && !nextArchiveValue('development_branch')) throw new AgoraError('INVALID_INPUT', 'Bind development_branch after verifying the current PR head.');
    }
    if (((archive.github_pr_url !== undefined && archive.github_pr_url !== topic.github_pr_url) ||
         (development_branch !== undefined && nextArchiveValue('development_branch') !== topic.development_branch)) &&
        topic.archive_destination === 'pull_request' && archive_destination === undefined) archive.archive_destination = null;
    if (archive_issue_url !== undefined) {
      const value = normalizeOptionalString(archive_issue_url);
      const issue = value === null ? null : githubTarget(value, { kind: 'private_issue', binding: true });
      if (issue?.base !== topic.archive_issue_url && topic.archive_issue_url && db.prepare(`SELECT 1 FROM checkpoints
        WHERE project_id=? AND topic_id=? AND (github_url=? OR instr(github_url,? || '#')=1) LIMIT 1`)
        .get(projectId, topicId, topic.archive_issue_url, topic.archive_issue_url)) {
        throw new AgoraError('CONFLICT', 'Keep the established archive Issue; historical URLs are not migrated automatically.', 409);
      }
      if (issue && issue.base !== topic.archive_issue_url && issue.repository !== getArchiveRepository()?.toLowerCase()) {
        throw new AgoraError('GITHUB_URL_MISMATCH', 'Archive Issue must belong to the configured private archive repository.');
      }
      if (issue) {
        const conflict = db.prepare('SELECT project_id,id FROM topics WHERE archive_issue_url=? AND NOT(project_id=? AND id=?)').get(issue.base, projectId, topicId);
        if (conflict) throw new AgoraError('CONFLICT', `Archive Issue is already bound to ${conflict.project_id}/${conflict.id}.`, 409);
      }
      archive.archive_issue_url = issue?.base ?? null;
    }
    if (archive_destination !== undefined) {
      if (archive_destination !== null && !['private_issue', 'pull_request'].includes(archive_destination)) throw new AgoraError('INVALID_INPUT', 'archive_destination must be private_issue, pull_request or null.');
      if (archive_destination === 'pull_request' && !nextArchiveValue('github_pr_url')) throw new AgoraError('ARCHIVE_TARGET_UNBOUND', 'Bind the current PR before choosing PR comments.');
      if (archive_destination === 'private_issue' && !nextArchiveValue('archive_issue_url') && !getArchiveRepository()) throw new AgoraError('ARCHIVE_NOT_CONFIGURED', 'Configure a private archive repository first.');
      archive.archive_destination = archive_destination;
    }
    for (const [key, value] of Object.entries(archive)) { sets.push(key + ' = ?'); args.push(value); }
    if (status !== undefined) {
      if (status !== 'open' && status !== 'closed') {
        throw new AgoraError('INVALID_INPUT', 'status must be "open" or "closed".', 400);
      }
      sets.push('status = ?');
      args.push(status);
    }
    if (sets.length === 0) {
      throw new AgoraError('INVALID_INPUT', 'No updatable fields provided.', 400);
    }
    const ts = nowMs();
    sets.push('updated_at = ?');
    args.push(ts, projectId, topicId);
    db.prepare(`UPDATE topics SET ${sets.join(', ')} WHERE project_id = ? AND id = ?`).run(...args);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(ts, projectId);
    return getTopic(projectId, topicId);
  }

  function getArchiveRepository() { return db.prepare('SELECT github_repo FROM archive_settings WHERE id=1').get().github_repo; }

  function configureArchive({ github_repo }) {
    if (github_repo === undefined) throw new AgoraError('INVALID_INPUT', 'Specify github_repo or null.');
    const repo = validateGithubRepo(github_repo)?.toLowerCase() ?? null;
    db.prepare('UPDATE archive_settings SET github_repo=? WHERE id=1').run(repo);
    return { github_repo: repo, verification_required: true };
  }

  function archiveContext({ project_id, topic_id }) {
    const project = getProject(project_id), topic = getTopic(project_id, topic_id);
    const canWrite = project.status === 'active' && topic.status === 'open';
    const repository = topic.archive_issue_url ? githubTarget(topic.archive_issue_url).repository : getArchiveRepository();
    const destination = topic.archive_destination ?? (topic.github_pr_url ? null : 'private_issue');
    let status, target;
    if (!destination) status = 'needs_choice';
    else if (destination === 'pull_request') { target = topic.github_pr_url; status = target ? 'ready' : 'needs_pr'; }
    else { target = topic.archive_issue_url; status = target ? 'ready' : repository ? 'needs_issue' : 'needs_configuration'; }
    if (!canWrite) status = 'read_only';
    const scope = `project=${project_id} topic=${topic_id} source=${project.github_repo?.toLowerCase() ?? 'none'}`;
    const marker = `<!-- agora-archive:v2 ${scope} instance=${topic.archive_instance_id} -->`;
    return {
      project_id, topic_id, project_status: project.status, topic_status: topic.status, writable: canWrite,
      source_repository: project.github_repo, source_issue_url: topic.github_issue_url,
      development_branch: topic.development_branch, github_pr_url: topic.github_pr_url,
      private_archive_repository: repository, archive_issue_url: topic.archive_issue_url,
      destination, selection: topic.archive_destination ? 'saved' : destination ? 'default' : 'required',
      status, target_url: target ?? null, fallback_allowed: false, verification_required: true,
      suggest_draft_pr: canWrite && !!project.github_repo && !!topic.development_branch && !topic.github_pr_url && !topic.archive_destination,
      lookup_marker: marker, history_lookup_marker: `<!-- agora-archive:v1 ${scope} -->`,
      suggested_issue_title: Array.from(`[${project.github_repo ?? project_id}] ${project.name} / ${topic.title}`).slice(0, 240).join(''),
      latest_archive_url: getLatestCheckpoint(project_id, topic_id)?.github_url ?? null,
    };
  }

  function deleteTopic(projectId, topicId) {
    getTopic(projectId, topicId);
    const result = db
      .prepare('DELETE FROM topics WHERE project_id = ? AND id = ?')
      .run(projectId, topicId);
    return { deleted: result.changes > 0, project_id: projectId, topic_id: topicId };
  }

  function clearData(projectId, topicId, dryRun = false) {
    if (projectId !== undefined) getProject(projectId);
    if (topicId !== undefined) getTopic(projectId, topicId);
    const where = topicId !== undefined ? ' WHERE project_id=? AND topic_id=?'
      : projectId !== undefined ? ' WHERE project_id=?' : '';
    const args = topicId !== undefined ? [projectId, topicId] : projectId !== undefined ? [projectId] : [];
    const topics = projectId === undefined ? db.prepare('SELECT project_id,id FROM topics').all()
      : topicId === undefined ? db.prepare('SELECT project_id,id FROM topics WHERE project_id=?').all(projectId)
      : [{ project_id: projectId, id: topicId }];
    const result = describeCleanup(db, dbPath, projectId, topicId, dryRun);
    if (!dryRun) {
      if (projectId === undefined) db.exec('DELETE FROM projects');
      else {
        for (const topic of topics) {
          const max = db.prepare('SELECT coalesce(max(id),0) AS n FROM messages WHERE project_id=? AND topic_id=?')
            .get(topic.project_id, topic.id).n;
          db.prepare(`INSERT INTO topic_resets(project_id,topic_id,generation,through_id) VALUES(?,?,1,?)
            ON CONFLICT(project_id,topic_id) DO UPDATE SET generation=generation+1, through_id=max(through_id,excluded.through_id)`)
            .run(topic.project_id, topic.id, max);
        }
        db.prepare('DELETE FROM checkpoints' + where).run(...args);
        db.prepare('DELETE FROM messages' + where).run(...args);
      }
    }
    return result;
  }

  function getLatestCheckpoint(projectId, topicId) {
    const row = db
      .prepare(
        `SELECT * FROM checkpoints
         WHERE project_id = ? AND topic_id = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(projectId, topicId);
    return formatCheckpointRow(row);
  }

  function postMessage({
    project_id,
    topic_id,
    author_name,
    body_md,
    reply_to_ids = [],
    client_hint = '',
    idempotency_key = null,
  }) {
    const topic = getTopic(project_id, topic_id);
    const author = validateNonEmptyString(author_name, 'author_name', 80);
    if (typeof body_md !== 'string' || !body_md.trim()) {
      throw new AgoraError('INVALID_INPUT', 'body_md must be a non-empty string.', 400);
    }
    const hint = client_hint === undefined || client_hint === null ? '' : String(client_hint).slice(0, 80);
    const idemKey = normalizeOptionalString(idempotency_key) ?? null;
    if (idemKey && idemKey.length > 128) {
      throw new AgoraError('INVALID_INPUT', 'idempotency_key max length is 128.', 400);
    }

    if (!Array.isArray(reply_to_ids)) {
      throw new AgoraError('INVALID_INPUT', 'reply_to_ids must be an array of integers.', 400);
    }
    const cleanReplies = [...new Set(reply_to_ids)].map((v) => {
      if (!Number.isInteger(v) || v <= 0) {
        throw new AgoraError('INVALID_INPUT', 'reply_to_ids entries must be positive integers.', 400);
      }
      return v;
    });

    if (idemKey) {
      const existing = db
        .prepare(
          `SELECT * FROM messages
           WHERE project_id = ? AND topic_id = ? AND idempotency_key = ?`,
        )
        .get(project_id, topic_id, idemKey);
      if (existing) {
        if (existing.author_name !== author || existing.body_md !== body_md ||
            existing.reply_to_ids !== JSON.stringify(cleanReplies)) {
          throw new AgoraError('RETRY_CONFLICT', 'This retry key already identifies a different message.', 409);
        }
        return {
          message: formatMessageReceipt(existing),
          deduplicated: true,
        };
      }
    }

    writable(getProject(project_id), topic);
    if (cleanReplies.length > 0) {
      const placeholders = cleanReplies.map(() => '?').join(',');
      const found = db
        .prepare(
          `SELECT id FROM messages
           WHERE project_id = ? AND topic_id = ? AND id IN (${placeholders})`,
        )
        .all(project_id, topic_id, ...cleanReplies);
      if (found.length !== cleanReplies.length) {
        throw new AgoraError(
          'INVALID_REPLY_TARGET',
          'One or more reply_to_ids do not exist in this project/topic.',
          400,
        );
      }
    }

    const ts = nowMs();
    const res = db
      .prepare(
        `INSERT INTO messages (project_id, topic_id, author_name, client_hint, reply_to_ids, body_md, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(project_id, topic_id, author, hint, JSON.stringify(cleanReplies), body_md, idemKey, ts);
    db.prepare('UPDATE topics SET updated_at = ? WHERE project_id = ? AND id = ?').run(
      ts,
      project_id,
      topic_id,
    );
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(ts, project_id);
    const created = db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(Number(res.lastInsertRowid));
    return {
      message: formatMessageReceipt(created),
      deduplicated: false,
    };
  }

  function getMessagesByIds(projectId, topicId, messageIds) {
    getTopic(projectId, topicId);
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      throw new AgoraError('INVALID_INPUT', 'message_ids must be a non-empty array.', 400);
    }
    if (messageIds.length > MAX_READ_IDS) {
      throw new AgoraError('INVALID_INPUT', `Max ${MAX_READ_IDS} message_ids per call.`, 400);
    }
    const cleanIds = [...new Set(messageIds)].map((v) => {
      if (!Number.isInteger(v) || v <= 0) {
        throw new AgoraError('INVALID_INPUT', 'message_ids entries must be positive integers.', 400);
      }
      return v;
    });
    const placeholders = cleanIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT * FROM messages
         WHERE project_id = ? AND topic_id = ? AND id IN (${placeholders})
         ORDER BY id ASC`,
      )
      .all(projectId, topicId, ...cleanIds);
    const foundSet = new Set(rows.map((r) => r.id));
    const missingIds = cleanIds.filter((id) => !foundSet.has(id));
    return {
      project_id: projectId,
      topic_id: topicId,
      messages: rows.map((r) => formatMessageRow(r, false)),
      missing_ids: missingIds,
    };
  }

  function requireMessage(pid, tid, id) {
    if (!Number.isSafeInteger(id) || id <= 0 ||
        !db.prepare('SELECT 1 FROM messages WHERE project_id=? AND topic_id=? AND id=?').get(pid, tid, id)) {
      const reset = db.prepare('SELECT through_id FROM topic_resets WHERE project_id=? AND topic_id=?').get(pid, tid);
      if (Number.isSafeInteger(id) && id > 0 && reset && id <= reset.through_id) {
        throw new AgoraError('READ_POSITION_RESET', 'This topic was cleared. Restart agora_catch_up without cursors or reopen the topic.', 409);
      }
      throw new AgoraError('INVALID_POSITION', 'Position must belong to this project and topic.');
    }
  }

  function catchUp({
    project_id: pid, topic_id: tid, after_message_id: after, before_message_id: before,
    coverage, through_message_id: through, include_summary, mode = 'full', limit = DEFAULT_LIMIT, byte_budget = DEFAULT_BYTE_BUDGET,
  }) {
    const project = getProject(pid);
    const topic = getTopic(pid, tid);
    const latest = getLatestCheckpoint(pid, tid);
    const start = latest?.covered_through_message_id ?? 0;
    const reverse = before !== undefined;
    const initial = !reverse && after === undefined && !coverage;
    const background = include_summary ?? initial;
    if (!['compact', 'full'].includes(mode) || [before, after, coverage].filter(v => v !== undefined).length > 1) {
      throw new AgoraError('INVALID_INPUT', 'Choose full or compact, with at most one cursor.');
    }
    let offset = 0;
    if (coverage) {
      const label = coverage.split('.')[0];
      const partial = label.startsWith('s');
      offset = partial ? Number(label.slice(1)) : 0;
      after = partial ? start : Number(label);
      if (after < start || coverage !== cursor(pid, tid, latest, partial ? label : after)) {
        throw new AgoraError('STALE_CURSOR', 'Checkpoint changed, topic cleared or invalid cursor. Restart catch-up without cursors.', 409);
      }
    }
    const position = before ?? after ?? start;
    if (reverse || position !== 0) requireMessage(pid, tid, position);
    if (through !== undefined) {
      requireMessage(pid, tid, through);
      if (reverse || through < position) throw new AgoraError('INVALID_POSITION', 'Invalid upper boundary.');
    }
    const fullChain = mode === 'full' && ((initial && background) || !!coverage);
    const result = {
      ...(background ? { project, topic } : {}),
      latest_checkpoint_id: latest?.id ?? null,
      latest_checkpoint: background ? latest : null,
      messages: [], has_more: false, has_older: false,
    };
    // Keep long cumulative minutes readable in clients that clip large tool results.
    // A partial-summary cursor is not a valid checkpoint position.
    if ((initial && background || offset) && latest && latest.summary_md.length > 6000) {
      const summary = latest.summary_md;
      let end = Math.min(summary.length, offset + 6000);
      if (/[\uD800-\uDBFF]/.test(summary[end - 1])) end--;
      result.latest_checkpoint = { ...latest, summary_md: summary.slice(offset, end),
        summary_offset: offset, summary_has_more: end < summary.length };
      if (end < summary.length) {
        return { ...result, has_more: true, continue_with: 'coverage',
          coverage: cursor(pid, tid, latest, 's' + end) };
      }
    }
    const summaryBytes = Buffer.byteLength(result.latest_checkpoint?.summary_md ?? '');
    const backgroundBytes = background ? Buffer.byteLength(JSON.stringify({ project, topic })) : 0;
    const budget = Math.max(1024, byte_budget);
    let remaining = budget - summaryBytes - backgroundBytes;
    result.summary_exceeds_budget = summaryBytes > budget;
    const rows = db.prepare(`SELECT * FROM messages WHERE project_id=? AND topic_id=?
      AND id ${reverse ? '<' : '>'} ? AND id <= ? ORDER BY id ${reverse ? 'DESC' : 'ASC'} LIMIT ?`)
      .iterate(pid, tid, position, through ?? Number.MAX_SAFE_INTEGER, Math.min(MAX_LIMIT, limit) + 1);
    for (const row of rows) {
      const item = formatMessageRow(row, mode === 'compact');
      const bytes = Buffer.byteLength(JSON.stringify(item));
      // Initial/summary-fragment pages may stand alone; message continuation must advance.
      if (result.messages.length === limit || result.messages.length === MAX_LIMIT ||
          (((fullChain && (initial || offset > 0) && summaryBytes) || result.messages.length) && bytes > remaining)) {
        result[reverse ? 'has_older' : 'has_more'] = true;
        break;
      }
      remaining -= bytes;
      result.messages.push(item);
    }
    const last = result.messages.at(-1)?.id ?? position;
    if (reverse) {
      result.messages.reverse();
      result.next_before_id = last;
    } else {
      result.next_after_id = last;
      if (fullChain) result.coverage = cursor(pid, tid, latest, last);
    }
    if (result.messages.some(m => m.truncated)) result.read_full = 'agora_read_message';
    if (result.has_more || result.has_older) {
      result.continue_with = fullChain ? 'coverage' : reverse ? 'before_message_id' : 'after_message_id';
    }
    return result;
  }

  function recordCheckpoint({
    project_id,
    topic_id,
    covered_through_message_id,
    coverage,
    github_url,
    summary_md,
    recorded_by,
  }) {
    const project = getProject(project_id);
    const topic = getTopic(project_id, topic_id);
    if (!Number.isInteger(covered_through_message_id) || covered_through_message_id <= 0) {
      throw new AgoraError(
        'INVALID_INPUT',
        'covered_through_message_id must be a positive integer.',
        400,
      );
    }
    if (typeof summary_md !== 'string' || summary_md.trim().length === 0) {
      throw new AgoraError('INVALID_INPUT', 'summary_md must be a non-empty string.', 400);
    }
    const recorder = validateNonEmptyString(recorded_by, 'recorded_by', 80);

    const targetMsg = db
      .prepare('SELECT id FROM messages WHERE project_id = ? AND topic_id = ? AND id = ?')
      .get(project_id, topic_id, covered_through_message_id);
    if (!targetMsg) {
      throw new AgoraError(
        'INVALID_CHECKPOINT_TARGET',
        `Message #${covered_through_message_id} does not exist in ${project_id}/${topic_id}.`,
        400,
      );
    }

    const parsed = githubTarget(github_url), validUrl = parsed.url;
    const latest = getLatestCheckpoint(project_id, topic_id);
    const previous = db.prepare(`SELECT * FROM checkpoints WHERE project_id=? AND topic_id=? AND github_url=?
      AND covered_through_message_id=? AND summary_md=? ORDER BY id DESC LIMIT 1`)
      .get(project_id, topic_id, validUrl, covered_through_message_id, summary_md);
    if (previous) {
      const resume = latest.id === previous.id
        ? { coverage: cursor(project_id, topic_id, latest, covered_through_message_id) }
        : { next: 'Historical checkpoint. Restart agora_catch_up without a cursor.' };
      return { ...formatCheckpointReceipt(previous), deduplicated: true, ...resume };
    }
    writable(project, topic);
    const target = archiveContext({ project_id, topic_id });
    if (target.status === 'needs_choice') throw new AgoraError('ARCHIVE_CHOICE_REQUIRED', 'Ask the host to choose the current PR or private Issue, then save archive_destination.', 409);
    if (target.status === 'needs_configuration') throw new AgoraError('ARCHIVE_NOT_CONFIGURED', 'Configure a private archive repository; no public fallback is allowed.', 409);
    if (target.status === 'needs_pr') throw new AgoraError('ARCHIVE_TARGET_UNBOUND', 'Bind the verified current PR; do not create one without user authorization.', 409);
    if (parsed.kind !== target.destination || (target.target_url && parsed.base !== target.target_url) ||
        (target.destination === 'private_issue' && parsed.repository !== target.private_archive_repository?.toLowerCase()) ||
        (target.destination === 'pull_request' && !parsed.comment)) {
      throw new AgoraError('GITHUB_URL_MISMATCH', 'URL must match the selected archive Issue or an ordinary Conversation Comment on the bound PR.');
    }
    if (latest && covered_through_message_id < latest.covered_through_message_id) {
      throw new AgoraError(
        'CHECKPOINT_REGRESSION',
        `covered_through_message_id (${covered_through_message_id}) cannot be less than current checkpoint (${latest.covered_through_message_id}).`,
        400,
      );
    }

    if (coverage !== cursor(project_id, topic_id, latest, covered_through_message_id)) {
      throw new AgoraError('INCOMPLETE_READ', 'Use coverage from consecutive full catch-up pages through this ID. Re-read if the checkpoint changed.', 409);
    }
    if (target.destination === 'private_issue' && !topic.archive_issue_url) updateTopic(project_id, topic_id, { archive_issue_url: parsed.base });
    const ts = nowMs();
    const res = db
      .prepare(
        `INSERT INTO checkpoints (project_id, topic_id, covered_through_message_id, github_url, summary_md, recorded_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(project_id, topic_id, covered_through_message_id, validUrl, summary_md, recorder, ts);
    db.prepare('UPDATE topics SET updated_at = ? WHERE project_id = ? AND id = ?').run(
      ts,
      project_id,
      topic_id,
    );
    const created = db
      .prepare('SELECT * FROM checkpoints WHERE id = ?')
      .get(Number(res.lastInsertRowid));
    return { ...formatCheckpointReceipt(created), coverage: cursor(project_id, topic_id, created, covered_through_message_id) };
  }

  function exportMarkdown({
    project_id,
    topic_id,
    mode = 'full',
    message_id,
    after_message_id,
    before_message_id,
    limit,
    include_checkpoints = false,
  }) {
    const project = getProject(project_id);
    const topic = getTopic(project_id, topic_id);
    if (!['single', 'range', 'full'].includes(mode)) {
      throw new AgoraError('INVALID_INPUT', 'mode must be "single", "range", or "full".', 400);
    }

    if (mode !== 'single' && message_id !== undefined) {
      throw new AgoraError('INVALID_INPUT', 'Use single mode for a message ID.');
    }
    if (typeof include_checkpoints !== 'boolean' || (include_checkpoints && mode === 'single')) {
      throw new AgoraError('INVALID_INPUT', 'include_checkpoints must be boolean and is only available for full/range exports.');
    }
    if (mode !== 'range' && (after_message_id !== undefined || before_message_id !== undefined)) {
      throw new AgoraError('INVALID_INPUT', 'Use range mode for boundaries.');
    }
    if (after_message_id !== undefined && after_message_id !== 0) requireMessage(project_id, topic_id, after_message_id);
    if (before_message_id !== undefined) requireMessage(project_id, topic_id, before_message_id);
    let rows;
    let hasMore = false;
    let nextAfterId = null;

    if (mode === 'single') {
      if (!Number.isInteger(message_id) || message_id <= 0) {
        throw new AgoraError('INVALID_INPUT', 'message_id is required for mode="single".', 400);
      }
      const row = db
        .prepare('SELECT * FROM messages WHERE project_id = ? AND topic_id = ? AND id = ?')
        .get(project_id, topic_id, message_id);
      if (!row) {
        throw new AgoraError('NOT_FOUND', `Message #${message_id} not found.`, 404);
      }
      rows = [row];
    } else {
      const conds = ['project_id = ?', 'topic_id = ?'];
      const args = [project_id, topic_id];
      if (mode === 'range') {
        if (after_message_id !== undefined) {
          conds.push('id > ?');
          args.push(after_message_id);
        }
        if (before_message_id !== undefined) {
          conds.push('id < ?');
          args.push(before_message_id);
        }
      }

      if (limit !== undefined) {
        const cleanLimit = Math.min(1000, Math.max(1, Number.isInteger(limit) ? limit : 200));
        args.push(cleanLimit + 1);
        const fetched = db
          .prepare(`SELECT * FROM messages WHERE ${conds.join(' AND ')} ORDER BY id ASC LIMIT ?`)
          .all(...args);
        if (fetched.length > cleanLimit) {
          hasMore = true;
          rows = fetched.slice(0, cleanLimit);
          nextAfterId = rows[rows.length - 1].id;
        } else {
          rows = fetched;
        }
      } else {
        rows = db
          .prepare(`SELECT * FROM messages WHERE ${conds.join(' AND ')} ORDER BY id ASC`)
          .all(...args);
      }
    }

    if (mode === 'single') {
      return { project_id, topic_id, message_count: 1, has_more: false, next_after_id: null, markdown: rows[0].body_md };
    }
    const parts = [`# ${project.name} / ${topic.title} (${project_id}/${topic_id})`];
    if (topic.github_issue_url) parts.push(`GitHub: ${topic.github_issue_url}`);
    parts.push('');
    const minutes = new Map();
    if (include_checkpoints && rows.length) {
      const checkpoints = db.prepare(`SELECT * FROM checkpoints WHERE project_id=? AND topic_id=?
        AND covered_through_message_id >= ? AND covered_through_message_id <= ?
        ORDER BY covered_through_message_id, id`).all(project_id, topic_id, rows[0].id, rows.at(-1).id);
      for (const checkpoint of checkpoints) {
        const list = minutes.get(checkpoint.covered_through_message_id) || [];
        list.push(checkpoint);
        minutes.set(checkpoint.covered_through_message_id, list);
      }
    }
    for (const row of rows) {
      const replies = parseReplyToIds(row.reply_to_ids);
      const replyText = replies.length > 0 ? ` | reply_to: ${replies.map((id) => `#${id}`).join(', ')}` : '';
      const iso = new Date(row.created_at).toISOString();
      parts.push(`## #${row.id} | ${row.author_name} | ${iso}${replyText}`);
      parts.push('');
      parts.push(row.body_md);
      parts.push('');
      for (const checkpoint of minutes.get(row.id) || []) {
        parts.push(`## 会议纪要 #${checkpoint.id} | 覆盖至 #${row.id} | ${new Date(checkpoint.created_at).toISOString()}`);
        parts.push('', `记录人：${checkpoint.recorded_by}`, `GitHub: ${checkpoint.github_url}`, '', checkpoint.summary_md, '');
      }
    }
    return {
      project_id,
      topic_id,
      message_count: rows.length,
      has_more: hasMore,
      next_after_id: nextAfterId,
      markdown: parts.join('\n'),
    };
  }

  return {
    db,
    dbPath,
    oauth,
    getArchiveRepository,
    configureArchive: atomic(configureArchive),
    archiveContext: atomic(archiveContext, false),
    close: () => db.close(),
    listProjects,
    getProject,
    createProject: atomic(createProject),
    updateProject: atomic(updateProject),
    deleteProject: atomic(deleteProject),
    listTopics,
    getTopic,
    createTopic: atomic(createTopic),
    updateTopic: atomic(updateTopic),
    deleteTopic: atomic(deleteTopic),
    clearTopic: atomic((pid, tid, dryRun = false) => clearData(pid, tid, dryRun)),
    clearProject: atomic((pid, dryRun = false) => clearData(pid, undefined, dryRun)),
    deleteAllProjects: atomic((dryRun = false) => clearData(undefined, undefined, dryRun)),
    getLatestCheckpoint,
    postMessage: atomic(postMessage),
    getMessagesByIds: atomic(getMessagesByIds, false),
    catchUp: atomic(catchUp, false),
    recordCheckpoint: atomic(recordCheckpoint),
    exportMarkdown: atomic(exportMarkdown, false),
  };
}

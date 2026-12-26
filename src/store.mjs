import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PROTOCOL_NOTICE } from './protocol.mjs';

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const COMPACT_PREVIEW_CHARS = 400;
const DEFAULT_BYTE_BUDGET = 32768;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_READ_IDS = 20;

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
  return value.trim();
}

function parseGithubUrl(value, label = 'github_url') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AgoraError('INVALID_INPUT', `${label} must be a valid https://github.com/ URL.`, 400);
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new AgoraError('INVALID_INPUT', `${label} must be a valid https://github.com/ URL.`, 400);
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') {
    throw new AgoraError('INVALID_INPUT', `${label} must use https://github.com/.`, 400);
  }
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2) {
    throw new AgoraError('INVALID_INPUT', `${label} must point to a GitHub repository path (owner/repo/...).`, 400);
  }
  return url;
}

function normalizeOptionalGithubIssueUrl(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  return parseGithubUrl(value, 'github_issue_url').href;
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
      body_md: row.body_md.slice(0, COMPACT_PREVIEW_CHARS),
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

function validateCheckpointGithubUrl(githubUrl, project, topic) {
  const url = parseGithubUrl(githubUrl, 'github_url');
  const segments = url.pathname.split('/').filter(Boolean);

  if (project.github_repo) {
    const repoPath = segments.length >= 2 ? `${segments[0]}/${segments[1]}`.toLowerCase() : '';
    if (repoPath !== project.github_repo.toLowerCase()) {
      throw new AgoraError(
        'GITHUB_URL_MISMATCH',
        `github_url must belong to bound repository ${project.github_repo}.`,
        400,
      );
    }
  }

  if (topic.github_issue_url) {
    const issueUrl = parseGithubUrl(topic.github_issue_url, 'github_issue_url');
    const normalizedPath = url.pathname.replace(/\/+$/, '').toLowerCase();
    const expectedPath = issueUrl.pathname.replace(/\/+$/, '').toLowerCase();
    if (normalizedPath !== expectedPath) {
      throw new AgoraError(
        'GITHUB_URL_MISMATCH',
        `github_url must match bound topic issue ${topic.github_issue_url}.`,
        400,
      );
    }
  }

  return url.href;
}

export function openStore(dbPath) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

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
  `);

  // Backward-compatible schema migration for existing V1 databases
  const checkpointCols = db.prepare('PRAGMA table_info(checkpoints)').all();
  if (!checkpointCols.some((c) => c.name === 'idempotency_key')) {
    db.exec('ALTER TABLE checkpoints ADD COLUMN idempotency_key TEXT');
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_checkpoints_idempotency
      ON checkpoints(project_id, topic_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
  `);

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
    if (typeof description !== 'string') {
      throw new AgoraError('INVALID_INPUT', 'description must be a string.', 400);
    }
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
      if (typeof description !== 'string') {
        throw new AgoraError('INVALID_INPUT', 'description must be a string.', 400);
      }
      sets.push('description = ?');
      args.push(description);
    }
    if (github_repo !== undefined) {
      sets.push('github_repo = ?');
      args.push(validateGithubRepo(github_repo));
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
        `SELECT t.project_id, t.id, t.title, t.github_issue_url, t.status, t.created_at, t.updated_at,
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

  function createTopic({ project_id, id, title, context = '', github_issue_url = null }) {
    getProject(project_id);
    validateSlug(id, 'id');
    const cleanTitle = validateNonEmptyString(title, 'title', 200);
    if (typeof context !== 'string') {
      throw new AgoraError('INVALID_INPUT', 'context must be a string.', 400);
    }
    const issueUrl = normalizeOptionalGithubIssueUrl(github_issue_url);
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
      `INSERT INTO topics (project_id, id, title, context, github_issue_url, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`,
    ).run(project_id, id, cleanTitle, context, issueUrl ?? null, ts, ts);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(ts, project_id);
    return getTopic(project_id, id);
  }

  function updateTopic(projectId, topicId, { title, context, github_issue_url, status } = {}) {
    getTopic(projectId, topicId);
    const sets = [];
    const args = [];
    if (title !== undefined) {
      sets.push('title = ?');
      args.push(validateNonEmptyString(title, 'title', 200));
    }
    if (context !== undefined) {
      if (typeof context !== 'string') {
        throw new AgoraError('INVALID_INPUT', 'context must be a string.', 400);
      }
      sets.push('context = ?');
      args.push(context);
    }
    if (github_issue_url !== undefined) {
      sets.push('github_issue_url = ?');
      args.push(normalizeOptionalGithubIssueUrl(github_issue_url));
    }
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

  function deleteTopic(projectId, topicId) {
    getTopic(projectId, topicId);
    const result = db
      .prepare('DELETE FROM topics WHERE project_id = ? AND id = ?')
      .run(projectId, topicId);
    return { deleted: result.changes > 0, project_id: projectId, topic_id: topicId };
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
    getTopic(project_id, topic_id);
    const author = validateNonEmptyString(author_name, 'author_name', 80);
    if (typeof body_md !== 'string' || body_md.length === 0) {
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
        return {
          message: formatMessageReceipt(existing),
          deduplicated: true,
        };
      }
    }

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
    try {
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
    } catch (err) {
      if (idemKey && String(err.message).includes('UNIQUE constraint failed')) {
        const existing = db
          .prepare(
            `SELECT * FROM messages
             WHERE project_id = ? AND topic_id = ? AND idempotency_key = ?`,
          )
          .get(project_id, topic_id, idemKey);
        if (existing) {
          return {
            message: formatMessageReceipt(existing),
            deduplicated: true,
          };
        }
      }
      throw err;
    }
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
      protocol_notice: PROTOCOL_NOTICE,
      project_id: projectId,
      topic_id: topicId,
      messages: rows.map((r) => formatMessageRow(r, false)),
      missing_ids: missingIds,
    };
  }

  function catchUp({
    project_id,
    topic_id,
    after_message_id,
    before_message_id,
    mode = 'full',
    limit = DEFAULT_LIMIT,
    byte_budget = DEFAULT_BYTE_BUDGET,
    include_summary,
  }) {
    const project = getProject(project_id);
    const topic = getTopic(project_id, topic_id);
    if (mode !== 'full' && mode !== 'compact') {
      throw new AgoraError('INVALID_INPUT', 'mode must be "full" or "compact".', 400);
    }
    if (after_message_id !== undefined && before_message_id !== undefined) {
      throw new AgoraError(
        'INVALID_INPUT',
        'Specify at most one of after_message_id or before_message_id.',
        400,
      );
    }
    if (
      after_message_id !== undefined &&
      (!Number.isInteger(after_message_id) || after_message_id < 0)
    ) {
      throw new AgoraError('INVALID_INPUT', 'after_message_id must be a non-negative integer.', 400);
    }
    if (
      before_message_id !== undefined &&
      (!Number.isInteger(before_message_id) || before_message_id <= 0)
    ) {
      throw new AgoraError('INVALID_INPUT', 'before_message_id must be a positive integer.', 400);
    }
    const cleanLimit = Math.min(MAX_LIMIT, Math.max(1, Number.isInteger(limit) ? limit : DEFAULT_LIMIT));
    const cleanBudget = Math.max(1024, Number.isInteger(byte_budget) ? byte_budget : DEFAULT_BYTE_BUDGET);

    const hasExplicitCursor = after_message_id !== undefined || before_message_id !== undefined;
    const shouldIncludeSummary =
      include_summary === undefined ? !hasExplicitCursor : Boolean(include_summary);

    const latestCheckpoint = getLatestCheckpoint(project_id, topic_id);
    const isCompact = mode === 'compact';

    let remainingBudget = cleanBudget;
    let summaryExceedsBudget = false;
    const summaryPayload = shouldIncludeSummary ? latestCheckpoint : null;
    if (summaryPayload) {
      const summaryBytes = Buffer.byteLength(summaryPayload.summary_md, 'utf8');
      if (summaryBytes > remainingBudget) {
        summaryExceedsBudget = true;
        remainingBudget = 0;
      } else {
        remainingBudget -= summaryBytes;
      }
    }

    const useBefore =
      before_message_id !== undefined ||
      (after_message_id === undefined && !latestCheckpoint);

    let messages = [];
    let hasMore = false;
    let nextAfterId = null;
    let hasOlder = false;
    let nextBeforeId = null;

    if (summaryExceedsBudget) {
      const cursor =
        after_message_id !== undefined
          ? after_message_id
          : latestCheckpoint.covered_through_message_id;
      const pending = db
        .prepare(
          `SELECT id FROM messages
           WHERE project_id = ? AND topic_id = ? AND id > ?
           ORDER BY id ASC LIMIT 1`,
        )
        .get(project_id, topic_id, cursor);
      if (pending) {
        hasMore = true;
        nextAfterId = cursor;
      }
    } else if (useBefore) {
      const rows =
        before_message_id !== undefined
          ? db
              .prepare(
                `SELECT * FROM messages
                 WHERE project_id = ? AND topic_id = ? AND id < ?
                 ORDER BY id DESC LIMIT ?`,
              )
              .all(project_id, topic_id, before_message_id, cleanLimit + 1)
          : db
              .prepare(
                `SELECT * FROM messages
                 WHERE project_id = ? AND topic_id = ?
                 ORDER BY id DESC LIMIT ?`,
              )
              .all(project_id, topic_id, cleanLimit + 1);

      const candidates = rows.slice(0, cleanLimit);
      let used = 0;
      const picked = [];
      for (const row of candidates) {
        const formatted = formatMessageRow(row, isCompact);
        const bytes = Buffer.byteLength(formatted.body_md, 'utf8') + 160;
        if (picked.length > 0 && used + bytes > remainingBudget) {
          hasOlder = true;
          break;
        }
        picked.push(formatted);
        used += bytes;
      }
      if (rows.length > cleanLimit) {
        hasOlder = true;
      }
      picked.reverse();
      messages = picked;
      if (hasOlder && messages.length > 0) {
        nextBeforeId = messages[0].id;
      }
    } else {
      const cursor =
        after_message_id !== undefined
          ? after_message_id
          : latestCheckpoint.covered_through_message_id;
      const rows = db
        .prepare(
          `SELECT * FROM messages
           WHERE project_id = ? AND topic_id = ? AND id > ?
           ORDER BY id ASC LIMIT ?`,
        )
        .all(project_id, topic_id, cursor, cleanLimit + 1);

      const candidates = rows.slice(0, cleanLimit);
      let used = 0;
      const picked = [];
      for (const row of candidates) {
        const formatted = formatMessageRow(row, isCompact);
        const bytes = Buffer.byteLength(formatted.body_md, 'utf8') + 160;
        if (picked.length > 0 && used + bytes > remainingBudget) {
          hasMore = true;
          break;
        }
        picked.push(formatted);
        used += bytes;
      }
      if (rows.length > cleanLimit) {
        hasMore = true;
      }
      messages = picked;
      if (hasMore && messages.length > 0) {
        nextAfterId = messages[messages.length - 1].id;
      }
    }

    const meta = shouldIncludeSummary
      ? {
          project: {
            id: project.id,
            name: project.name,
            description: project.description,
            github_repo: project.github_repo,
            status: project.status,
          },
          topic: {
            id: topic.id,
            title: topic.title,
            context: topic.context,
            github_issue_url: topic.github_issue_url,
            status: topic.status,
          },
        }
      : {
          project: { id: project.id, github_repo: project.github_repo },
          topic: { id: topic.id, github_issue_url: topic.github_issue_url },
        };

    const cursorAfterId =
      summaryExceedsBudget && nextAfterId !== null
        ? nextAfterId
        : messages.length > 0
          ? messages[messages.length - 1].id
          : after_message_id !== undefined
            ? after_message_id
            : latestCheckpoint
              ? latestCheckpoint.covered_through_message_id
              : 0;

    return {
      protocol_notice: PROTOCOL_NOTICE,
      ...meta,
      latest_checkpoint: summaryPayload,
      summary_exceeds_budget: summaryExceedsBudget,
      messages,
      cursor_after_id: cursorAfterId,
      has_more: hasMore,
      next_after_id: nextAfterId,
      has_older: hasOlder,
      next_before_id: nextBeforeId,
    };
  }

  function recordCheckpoint({
    project_id,
    topic_id,
    covered_through_message_id,
    github_url,
    summary_md,
    recorded_by,
    idempotency_key = null,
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
    const idemKey = normalizeOptionalString(idempotency_key) ?? null;
    if (idemKey && idemKey.length > 128) {
      throw new AgoraError('INVALID_INPUT', 'idempotency_key max length is 128.', 400);
    }

    if (idemKey) {
      const existing = db
        .prepare(
          `SELECT * FROM checkpoints
           WHERE project_id = ? AND topic_id = ? AND idempotency_key = ?`,
        )
        .get(project_id, topic_id, idemKey);
      if (existing) {
        return {
          ...formatCheckpointReceipt(existing),
          deduplicated: true,
        };
      }
    }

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

    const validUrl = validateCheckpointGithubUrl(github_url, project, topic);
    const latest = getLatestCheckpoint(project_id, topic_id);
    if (latest && covered_through_message_id < latest.covered_through_message_id) {
      throw new AgoraError(
        'CHECKPOINT_REGRESSION',
        `covered_through_message_id (${covered_through_message_id}) cannot be less than current checkpoint (${latest.covered_through_message_id}).`,
        400,
      );
    }

    // Natural retry safety: identical retry against the latest checkpoint returns deduplicated receipt.
    if (
      latest &&
      latest.covered_through_message_id === covered_through_message_id &&
      latest.github_url === validUrl &&
      latest.summary_md === summary_md
    ) {
      return {
        ...formatCheckpointReceipt(latest),
        deduplicated: true,
      };
    }

    const ts = nowMs();
    try {
      const res = db
        .prepare(
          `INSERT INTO checkpoints (project_id, topic_id, covered_through_message_id, github_url, summary_md, recorded_by, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          project_id,
          topic_id,
          covered_through_message_id,
          validUrl,
          summary_md,
          recorder,
          idemKey,
          ts,
        );
      db.prepare('UPDATE topics SET updated_at = ? WHERE project_id = ? AND id = ?').run(
        ts,
        project_id,
        topic_id,
      );
      const created = db
        .prepare('SELECT * FROM checkpoints WHERE id = ?')
        .get(Number(res.lastInsertRowid));
      return {
        ...formatCheckpointReceipt(created),
        deduplicated: false,
      };
    } catch (err) {
      if (idemKey && String(err.message).includes('UNIQUE constraint failed')) {
        const existing = db
          .prepare(
            `SELECT * FROM checkpoints
             WHERE project_id = ? AND topic_id = ? AND idempotency_key = ?`,
          )
          .get(project_id, topic_id, idemKey);
        if (existing) {
          return {
            ...formatCheckpointReceipt(existing),
            deduplicated: true,
          };
        }
      }
      throw err;
    }
  }

  function exportMarkdown({
    project_id,
    topic_id,
    mode = 'full',
    message_id,
    after_message_id,
    before_message_id,
    limit,
  }) {
    const project = getProject(project_id);
    const topic = getTopic(project_id, topic_id);
    if (!['single', 'range', 'full'].includes(mode)) {
      throw new AgoraError('INVALID_INPUT', 'mode must be "single", "range", or "full".', 400);
    }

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

    const parts = [];
    if (mode !== 'single') {
      parts.push(`# ${project.name} / ${topic.title} (${project_id}/${topic_id})`);
      if (project.github_repo) parts.push(`Repository: ${project.github_repo}`);
      if (topic.github_issue_url) parts.push(`GitHub: ${topic.github_issue_url}`);
      parts.push('');
    }
    for (const row of rows) {
      const replies = parseReplyToIds(row.reply_to_ids);
      const replyText = replies.length > 0 ? ` | reply_to: ${replies.map((id) => `#${id}`).join(', ')}` : '';
      const iso = new Date(row.created_at).toISOString();
      parts.push(`## #${row.id} | ${row.author_name} | ${iso}${replyText}`);
      parts.push('');
      parts.push(row.body_md);
      parts.push('');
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
    close: () => db.close(),
    listProjects,
    getProject,
    createProject,
    updateProject,
    deleteProject,
    listTopics,
    getTopic,
    createTopic,
    updateTopic,
    deleteTopic,
    getLatestCheckpoint,
    postMessage,
    getMessagesByIds,
    catchUp,
    recordCheckpoint,
    exportMarkdown,
  };
}

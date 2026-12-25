import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { handleMcpMessage } from './mcp.mjs';
import { ENTER_RULES, PROTOCOL_NOTICE } from './protocol.mjs';
import { AgoraError } from './store.mjs';

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

function sha256(str) {
  return createHash('sha256').update(str, 'utf8').digest();
}

export function compileTokens(tokens) {
  return (tokens || [])
    .map((t) => String(t).trim())
    .filter((t) => t.length > 0)
    .map((t) => sha256(t));
}

function isAuthorized(req, tokenDigests) {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string' || !header.startsWith('Bearer ')) {
    return false;
  }
  const provided = header.slice(7).trim();
  if (!provided) return false;
  const providedDigest = sha256(provided);
  let match = false;
  for (const expected of tokenDigests) {
    if (timingSafeEqual(providedDigest, expected)) {
      match = true;
    }
  }
  return match;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new AgoraError('PAYLOAD_TOO_LARGE', 'Request body exceeds 2 MiB.', 413);
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AgoraError('INVALID_JSON', 'Request body must be a JSON object.', 400);
    }
    return parsed;
  } catch (err) {
    if (err instanceof AgoraError) throw err;
    throw new AgoraError('INVALID_JSON', 'Invalid JSON body.', 400);
  }
}

function parseIntParam(raw, label) {
  if (raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    throw new AgoraError('INVALID_INPUT', `${label} must be an integer.`, 400);
  }
  return n;
}

export function createAgoraServer(store, { tokens = [] } = {}) {
  const tokenDigests = compileTokens(tokens);
  if (tokenDigests.length === 0) {
    throw new Error('At least one Bearer token is required to start the Agora server.');
  }

  return createServer(async (req, res) => {
    try {
      const method = req.method || 'GET';
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (pathname === '/healthz' && method === 'GET') {
        return sendJson(res, 200, { ok: true, service: 'agora' });
      }

      if (!isAuthorized(req, tokenDigests)) {
        return sendJson(res, 401, {
          error: 'UNAUTHORIZED',
          message: 'Valid Authorization: Bearer <token> required.',
        });
      }

      // Streamable HTTP MCP endpoint
      if (pathname === '/mcp') {
        if (method === 'GET') {
          res.writeHead(405, { Allow: 'POST, DELETE' });
          res.end();
          return;
        }
        if (method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (method === 'POST') {
          const payload = await readJsonBody(req);
          const result = handleMcpMessage(store, payload);
          if (result.status === 202) {
            res.writeHead(202);
            res.end();
            return;
          }
          return sendJson(res, result.status, result.body);
        }
        res.writeHead(405, { Allow: 'POST, DELETE' });
        res.end();
        return;
      }

      // Explicitly block HTTP DELETE across V1 API (destructive deletes are CLI-only)
      if (method === 'DELETE') {
        return sendJson(res, 405, {
          error: 'METHOD_NOT_ALLOWED',
          message: 'Deletion is CLI-only in Agora V1.',
        });
      }

      // REST API routes
      if (pathname === '/api/v1/guide' && method === 'GET') {
        return sendJson(res, 200, {
          protocol_notice: PROTOCOL_NOTICE,
          rules: ENTER_RULES,
        });
      }

      if (pathname === '/api/v1/projects') {
        if (method === 'GET') {
          const status = url.searchParams.get('status') || undefined;
          return sendJson(res, 200, {
            protocol_notice: PROTOCOL_NOTICE,
            projects: store.listProjects({ status }),
          });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const project = store.createProject(body);
          return sendJson(res, 201, { project });
        }
      }

      const projectMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)$/);
      if (projectMatch) {
        const pid = decodeURIComponent(projectMatch[1]);
        if (method === 'GET') {
          return sendJson(res, 200, { project: store.getProject(pid) });
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, { project: store.updateProject(pid, body) });
        }
      }

      const topicsMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/topics$/);
      if (topicsMatch) {
        const pid = decodeURIComponent(topicsMatch[1]);
        if (method === 'GET') {
          const status = url.searchParams.get('status') || undefined;
          return sendJson(res, 200, {
            protocol_notice: PROTOCOL_NOTICE,
            project_id: pid,
            topics: store.listTopics(pid, { status }),
          });
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 201, { topic: store.createTopic({ ...body, project_id: pid }) });
        }
      }

      const topicMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/topics\/([^/]+)$/);
      if (topicMatch) {
        const pid = decodeURIComponent(topicMatch[1]);
        const tid = decodeURIComponent(topicMatch[2]);
        if (method === 'GET') {
          return sendJson(res, 200, { topic: store.getTopic(pid, tid) });
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, { topic: store.updateTopic(pid, tid, body) });
        }
      }

      const catchUpMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/topics\/([^/]+)\/catch-up$/,
      );
      if (catchUpMatch && method === 'GET') {
        const pid = decodeURIComponent(catchUpMatch[1]);
        const tid = decodeURIComponent(catchUpMatch[2]);
        const includeSummaryRaw = url.searchParams.get('include_summary');
        const data = store.catchUp({
          project_id: pid,
          topic_id: tid,
          after_message_id: parseIntParam(url.searchParams.get('after_message_id'), 'after_message_id'),
          before_message_id: parseIntParam(url.searchParams.get('before_message_id'), 'before_message_id'),
          mode: url.searchParams.get('mode') || 'full',
          limit: parseIntParam(url.searchParams.get('limit'), 'limit'),
          byte_budget: parseIntParam(url.searchParams.get('byte_budget'), 'byte_budget'),
          include_summary: includeSummaryRaw === null ? true : includeSummaryRaw !== 'false',
        });
        return sendJson(res, 200, data);
      }

      const messagesMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/topics\/([^/]+)\/messages$/,
      );
      if (messagesMatch) {
        const pid = decodeURIComponent(messagesMatch[1]);
        const tid = decodeURIComponent(messagesMatch[2]);
        if (method === 'GET') {
          const idsParam = url.searchParams.get('ids');
          if (idsParam) {
            const ids = idsParam.split(',').map((s) => Number(s.trim()));
            return sendJson(res, 200, store.getMessagesByIds(pid, tid, ids));
          }
          const data = store.catchUp({
            project_id: pid,
            topic_id: tid,
            after_message_id: parseIntParam(url.searchParams.get('after_id'), 'after_id'),
            before_message_id: parseIntParam(url.searchParams.get('before_id'), 'before_id'),
            mode: url.searchParams.get('mode') || 'full',
            limit: parseIntParam(url.searchParams.get('limit'), 'limit'),
            include_summary: false,
          });
          return sendJson(res, 200, data);
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const result = store.postMessage({ ...body, project_id: pid, topic_id: tid });
          return sendJson(res, result.deduplicated ? 200 : 201, result);
        }
      }

      const checkpointsMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/topics\/([^/]+)\/checkpoints$/,
      );
      if (checkpointsMatch && method === 'POST') {
        const pid = decodeURIComponent(checkpointsMatch[1]);
        const tid = decodeURIComponent(checkpointsMatch[2]);
        const body = await readJsonBody(req);
        const checkpoint = store.recordCheckpoint({ ...body, project_id: pid, topic_id: tid });
        return sendJson(res, 201, { checkpoint });
      }

      const exportMatch = pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/topics\/([^/]+)\/export\.md$/,
      );
      if (exportMatch && method === 'GET') {
        const pid = decodeURIComponent(exportMatch[1]);
        const tid = decodeURIComponent(exportMatch[2]);
        const result = store.exportMarkdown({
          project_id: pid,
          topic_id: tid,
          mode: url.searchParams.get('mode') || 'full',
          message_id: parseIntParam(url.searchParams.get('message_id'), 'message_id'),
          after_message_id: parseIntParam(url.searchParams.get('after_message_id'), 'after_message_id'),
          before_message_id: parseIntParam(url.searchParams.get('before_message_id'), 'before_message_id'),
          limit: parseIntParam(url.searchParams.get('limit'), 'limit'),
        });
        const headers = {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Cache-Control': 'no-store',
        };
        if (result.has_more) {
          headers['X-Agora-Has-More'] = 'true';
          headers['X-Agora-Next-After-Id'] = String(result.next_after_id);
        }
        res.writeHead(200, headers);
        res.end(result.markdown);
        return;
      }

      return sendJson(res, 404, { error: 'NOT_FOUND', message: 'Route not found.' });
    } catch (err) {
      if (err instanceof AgoraError) {
        return sendJson(res, err.status, { error: err.code, message: err.message });
      }
      console.error('[agora] request error:', err);
      return sendJson(res, 500, { error: 'INTERNAL_ERROR', message: 'Internal server error.' });
    }
  });
}

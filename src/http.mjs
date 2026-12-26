import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { access } from './auth.mjs';
import { handleMcp, execute } from './mcp.mjs';
import { AgoraError } from './store.mjs';

const page = readFileSync(new URL('./welcome.html', import.meta.url), 'utf8');
const MAX_BODY_BYTES = 2 * 1024 * 1024;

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
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new AgoraError('CONTENT_TYPE', 'Use application/json.', 415);
  }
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
    const parsed = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)));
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
  if (!Number.isSafeInteger(n) || !/^\d+$/.test(raw)) {
    throw new AgoraError('INVALID_INPUT', `${label} must be an integer.`, 400);
  }
  return n;
}

export function createAgoraServer(store, options = {}) {
  const auth = access(options);
  return createServer(async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      const { method, headers } = req;
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (method === 'GET' && path === '/') {
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        const mode = auth.metadata ? (auth.hasStaticToken ? '支持浏览器授权或密钥' : '仅浏览器授权') : '需要访问密钥';
        return sendText(res, 200, page.replace('{{auth}}', mode), 'text/html; charset=utf-8');
      }
      if (method === 'GET' && path === '/healthz') return sendJson(res, 200, { ok: true, service: 'agora' });
      if (method === 'GET' && auth.metadata &&
          ['/\.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'].includes(path)) {
        return sendJson(res, 200, auth.metadata);
      }
      if (headers.origin && headers.origin !== auth.origin &&
          !['127.0.0.1', 'localhost'].some(h => headers.origin === 'http://' + h + ':' + req.socket.localPort)) {
        return sendJson(res, 403, { error: 'UNTRUSTED_ORIGIN' });
      }
      if (!await auth.accepts(headers.authorization, path)) {
        res.setHeader('WWW-Authenticate', auth.challenge);
        return sendJson(res, 401, { error: 'UNAUTHORIZED' });
      }
      if (path === '/mcp') {
        if (method === 'DELETE') return res.writeHead(204).end();
        if (method !== 'POST') return res.writeHead(405, { Allow: 'POST, DELETE' }).end();
        return await handleMcp(store, req, res, await readJsonBody(req));
      }
      if (method === 'DELETE') return sendJson(res, 405, { error: 'CLI_ONLY' });
      const data = await route(store, req, url);
      if (data.markdown !== undefined) {
        if (data.has_more) {
          res.setHeader('X-Agora-Has-More', 'true');
          res.setHeader('X-Agora-Next-After-Id', String(data.next_after_id));
        }
        res.setHeader('Content-Disposition', 'attachment; filename="agora.md"');
        return sendText(res, 200, data.markdown, 'text/markdown; charset=utf-8');
      }
      return sendJson(res, method === 'POST' && !data.deduplicated && !data.checkpoint?.deduplicated ? 201 : 200, data);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof AgoraError) return sendJson(res, err.status, { error: err.code, message: err.message });
      return sendJson(res, 500, { error: 'INTERNAL_ERROR' });
    }
  });
}

async function route(store, req, { pathname, searchParams: q }) {
  const { method } = req;
  const get = method === 'GET';
  const post = method === 'POST';
  const run = (action, input) => execute(store, action, input);
  if (get && pathname === '/api/v1/guide') return run('enter', { guide: true });
  const match = /^\/api\/v1\/projects(?:\/([^/]+)(?:\/(topics)(?:\/([^/]+)(?:\/([^/]+))?)?)?)?$/.exec(pathname);
  if (!match) throw new AgoraError('NOT_FOUND', 'Unknown route.', 404);
  const [, project_id, topics, topic_id, leaf] = match;
  const scope = topic_id ? { project_id, topic_id } : { project_id };
  const body = post || method === 'PATCH' ? await readJsonBody(req) : {};
  if ('project_id' in body || 'topic_id' in body) {
    throw new AgoraError('INVALID_INPUT', 'Use project/topic IDs in the path only.');
  }
  const status = q.get('status') ?? undefined;
  if (!project_id) {
    if (get) return run('enter', { status });
    if (post) return run('create_project', body);
  } else if (topics && !topic_id) {
    if (get) return run('list_topics', { project_id, status });
    if (post) return run('create_topic', { project_id, ...body });
  } else if (!leaf) {
    if (get) return topic_id ? { topic: store.getTopic(project_id, topic_id) } : { project: store.getProject(project_id) };
    if (method === 'PATCH') return run('update_meta', { ...scope, ...body });
  } else if (post && ['messages', 'checkpoints'].includes(leaf)) {
    return run(leaf === 'messages' ? 'post' : 'record_checkpoint', { ...scope, ...body });
  } else if (get) {
    const number = k => parseIntParam(q.get(k), k);
    const common = {
      ...scope, mode: q.get('mode') ?? undefined, limit: number('limit'),
      after_message_id: number('after_message_id') ?? number('after_id'),
      before_message_id: number('before_message_id') ?? number('before_id'),
    };
    if (leaf === 'export.md') return run('export_markdown', { ...common, message_id: number('message_id') });
    if (leaf === 'messages' && q.has('ids')) {
      return run('read_message', { ...scope, message_ids: q.get('ids').split(',').map(Number) });
    }
    if (leaf === 'catch-up' || leaf === 'messages') {
      const include = q.get('include_summary');
      return run('catch_up', {
        ...common, through_message_id: number('through_message_id'), byte_budget: number('byte_budget'), coverage: q.get('coverage') ?? undefined,
        include_summary: leaf === 'messages' ? false : include === null ? undefined : include === 'true',
      });
    }
  }
  throw new AgoraError('NOT_FOUND', 'Unknown route or method.', 404);
}

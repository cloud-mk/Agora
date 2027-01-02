import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { access, siteOrigin } from './auth.mjs';
import { handleMcp, execute } from './mcp.mjs';
import { AgoraError } from './store.mjs';
import { INITIALIZE_INSTRUCTIONS, ROOM_TERMINOLOGY } from './protocol.mjs';

const files = new Map([
  ['/', ['welcome.html', 'text/html']], ['/room.css', ['room.css', 'text/css']], ['/room.js', ['room.js', 'text/javascript']],
].map(([path, [name, type]]) => [path, { type, body: readFileSync(new URL(name, import.meta.url), 'utf8') }]));

function entry(origin) {
  return `# Agora · private meeting room
${INITIALIZE_INSTRUCTIONS}
${ROOM_TERMINOLOGY}
- MCP: ${origin}/mcp (Streamable HTTP). Use Bearer or browser sign-in, then agora_enter. Guide: agora://guide/full
- HTTP: Authorization: Bearer <room password>. GET ${origin}/api/v1/projects then /api/v1/projects/{project}/topics.
- GET /api/v1/projects/{project}/topics/{topic}/catch-up. Continue has_more with coverage. Use after_message_id for deltas.
- POST /api/v1/projects/{project}/topics/{topic}/messages with JSON author_name, body_md, optional reply_to_ids and stable idempotency_key.
- Private guide: ${origin}/api/v1/guide
- Browser: ${origin}/ — sign in, select project and topic. Only submit on request.
Never put passwords in URLs or messages. Follow the private guide for your independent judgment, posting authorization and client report. No execution.
`;
}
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

async function readJsonBody(req, rpc = false) {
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
  if (!rpc && total === 0) return {};
  try {
    const parsed = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (rpc) return parsed;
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

function parseBooleanParam(raw, label) {
  if (raw === null) return undefined;
  if (!['true', 'false'].includes(raw)) throw new AgoraError('INVALID_INPUT', label + ' must be true or false.');
  return raw === 'true';
}

export function createAgoraServer(store, options = {}) {
  const configured = options.publicUrl && siteOrigin(options.publicUrl);
  if (!options.tokens?.some(t => t.trim())) throw new Error('Set a room password first.');
  let auth;
  return createServer(async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      // Native form POSTs can send Origin: null with no-referrer.
      res.setHeader('Referrer-Policy', 'strict-origin');
      const { method, headers } = req;
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      auth ??= access({ ...options, oauth: store.oauth }, configured || 'http://127.0.0.1:' + req.socket.localPort);
      const { origin } = auth;
      res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
      if (method === 'GET' && files.has(path)) {
        const { body, type } = files.get(path);
        return sendText(res, 200, body.replaceAll('{{origin}}', origin), type + '; charset=utf-8');
      }
      if (method === 'GET' && path === '/llms.txt') return sendText(res, 200, entry(origin));
      if (method === 'GET' && path === '/healthz') return sendJson(res, 200, { ok: true, service: 'agora' });
      const form = ['/consent', '/login', '/logout'].includes(path) && method === 'POST';
      if ((headers.origin || form) && headers.origin !== origin) {
        return sendJson(res, 403, { error: 'UNTRUSTED_ORIGIN', message: '请从配置的会议室地址操作。' });
      }
      if (['/authorize', '/consent', '/token', '/register', '/.well-known/oauth-authorization-server',
        '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'].includes(path)) {
        if (path === '/.well-known/oauth-protected-resource') req.url = path + '/mcp';
        return auth.app(req, res);
      }
      if (form && path === '/logout') {
        auth.logout(req, res);
        return sendJson(res, 200, { ok: true });
      }
      const login = form && path === '/login';
      const status = login ? auth.password(req, (await readJsonBody(req)).password) : auth.authorize(req, path);
      if (status === 429) {
        res.setHeader('Retry-After', '60');
        return sendJson(res, 429, { error: 'TOO_MANY_ATTEMPTS', message: '尝试过多，请一分钟后重试。' });
      }
      if (status !== 200) {
        if (status === 401) res.setHeader('WWW-Authenticate', path === '/mcp' ? auth.challenge : 'Bearer realm="Agora"');
        return sendJson(res, status, { error: status === 401 ? 'UNAUTHORIZED' : 'UNTRUSTED_ORIGIN',
          message: login ? '会议室密码不正确。' : '请检查会议室地址和密码，或重新登录。' });
      }
      if (login) {
        auth.login(req, res);
        return sendJson(res, 200, { ok: true });
      }
      if (path === '/mcp') {
        if (method === 'DELETE') return res.writeHead(204).end();
        if (method !== 'POST') return res.writeHead(405, { Allow: 'POST, DELETE' }).end();
        let payload;
        try { payload = await readJsonBody(req, true); }
        catch (err) {
          if (err.code !== 'INVALID_JSON') throw err;
          return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
        }
        return await handleMcp(store, req, res, payload);
      }
      if (method === 'DELETE') return sendJson(res, 405, { error: 'CLI_ONLY' });
      const data = await route(store, req, url);
      if (data.markdown !== undefined) {
        if (data.has_more) {
          res.setHeader('X-Agora-Has-More', 'true');
          res.setHeader('X-Agora-Next-After-Id', String(data.next_after_id));
        }
        res.setHeader('Content-Disposition', `attachment; filename="${data.project_id}-${data.topic_id}.md"`);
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
  if (pathname === '/api/v1/archive-settings') {
    if (get) return { github_repo: store.getArchiveRepository(), verification_required: true };
    if (post || method === 'PATCH') return run('configure_archive', await readJsonBody(req));
    throw new AgoraError('NOT_FOUND', 'Unknown archive settings operation.', 404);
  }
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
    if (leaf === 'archive-context') return run('archive_context', scope);
    const number = k => parseIntParam(q.get(k), k);
    const common = {
      ...scope, mode: q.get('mode') ?? undefined, limit: number('limit'),
      after_message_id: number('after_message_id') ?? number('after_id'),
      before_message_id: number('before_message_id') ?? number('before_id'),
    };
    if (leaf === 'export.md') return run('export_markdown', { ...common, message_id: number('message_id'),
      include_checkpoints: parseBooleanParam(q.get('include_checkpoints'), 'include_checkpoints') });
    if (leaf === 'messages' && q.has('ids')) {
      return run('read_message', { ...scope, message_ids: q.get('ids').split(',').map(Number) });
    }
    if (leaf === 'catch-up' || leaf === 'messages') {
      const include = q.get('include_summary');
      if (![null, 'true', 'false'].includes(include)) throw new AgoraError('INVALID_INPUT', 'include_summary must be true or false.');
      return run('catch_up', {
        ...common, through_message_id: number('through_message_id'), byte_budget: number('byte_budget'), coverage: q.get('coverage') ?? undefined,
        include_summary: include === null ? (leaf === 'messages' ? false : undefined) : include === 'true',
      });
    }
  }
  throw new AgoraError('NOT_FOUND', 'Unknown route or method.', 404);
}

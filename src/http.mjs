import { createServer } from 'node:http';
import { createAuthManager, deriveRequestOrigin } from './auth.mjs';
import { handleMcpPayload } from './mcp.mjs';
import { renderAuthorizeHtml, renderLandingHtml, renderLlmsGuide } from './portal.mjs';
import { ENTER_RULES, FULL_GUIDE_MD, PROTOCOL_NOTICE } from './protocol.mjs';
import { AgoraError } from './store.mjs';

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    ...extraHeaders,
  });
  res.end(html);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

async function readRawBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new AgoraError('PAYLOAD_TOO_LARGE', 'Request body exceeds 2 MiB.', 413);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonValue(req, { allowArray = false } = {}) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      throw new AgoraError('INVALID_JSON', 'Request body must be a JSON object.', 400);
    }
    if (Array.isArray(parsed) && !allowArray) {
      throw new AgoraError('INVALID_JSON', 'Request body must be a JSON object.', 400);
    }
    return parsed;
  } catch (err) {
    if (err instanceof AgoraError) throw err;
    throw new AgoraError('INVALID_JSON', 'Invalid JSON body.', 400);
  }
}

async function readFormOrJson(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (ct.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new AgoraError('INVALID_INPUT', 'Expected form-urlencoded or JSON object body.', 400);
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

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function createAgoraServer(store, { tokens = [], fetchImpl } = {}) {
  const auth = createAuthManager(tokens, { fetchImpl });

  return createServer(async (req, res) => {
    try {
      const method = req.method || 'GET';
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const origin = deriveRequestOrigin(req);

      // Public discovery CORS preflight (never exposes private endpoints)
      if (
        method === 'OPTIONS' &&
        (pathname.startsWith('/.well-known/') || pathname === '/oauth/register' || pathname === '/oauth/token')
      ) {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        });
        res.end();
        return;
      }

      // Public health & onboarding (zero private project/message data)
      if (pathname === '/healthz' && method === 'GET') {
        return sendJson(res, 200, { ok: true, service: 'agora' });
      }

      if (pathname === '/llms.txt' && method === 'GET') {
        return sendText(res, 200, renderLlmsGuide(origin), 'text/markdown; charset=utf-8');
      }

      if (pathname === '/' && method === 'GET') {
        const accept = String(req.headers.accept || '');
        if (accept.includes('text/markdown') || accept.includes('text/plain')) {
          return sendText(res, 200, renderLlmsGuide(origin), 'text/markdown; charset=utf-8');
        }
        return sendHtml(res, 200, renderLandingHtml(origin));
      }

      // Public OAuth 2.1 Discovery & Dynamic Client Registration
      if (
        (pathname === '/.well-known/oauth-protected-resource' ||
          pathname === '/.well-known/oauth-protected-resource/mcp') &&
        method === 'GET'
      ) {
        return sendJson(res, 200, auth.getProtectedResourceMetadata(origin), {
          'Access-Control-Allow-Origin': '*',
        });
      }

      if (
        (pathname === '/.well-known/oauth-authorization-server' ||
          pathname === '/.well-known/openid-configuration') &&
        method === 'GET'
      ) {
        return sendJson(res, 200, auth.getAuthorizationServerMetadata(origin), {
          'Access-Control-Allow-Origin': '*',
        });
      }

      if (pathname === '/oauth/register' && method === 'POST') {
        const body = await readJsonValue(req);
        const result = auth.registerClient(body);
        if (result.error) {
          return sendJson(res, 400, result, { 'Access-Control-Allow-Origin': '*' });
        }
        return sendJson(res, 201, result, { 'Access-Control-Allow-Origin': '*' });
      }

      if (pathname === '/oauth/authorize' && (method === 'GET' || method === 'POST')) {
        const form = method === 'POST' ? await readFormOrJson(req) : {};
        const pick = (k) => (method === 'POST' ? String(form[k] ?? '') : url.searchParams.get(k) || '');

        const clientId = pick('client_id');
        const redirectUri = pick('redirect_uri');
        const responseType = pick('response_type');
        const state = pick('state');
        const codeChallenge = pick('code_challenge');
        const codeChallengeMethod = pick('code_challenge_method');
        const resource = pick('resource');
        const scope = pick('scope');

        if (responseType !== 'code') {
          return sendHtml(res, 400, '<h1>Unsupported response_type</h1><p>Only response_type=code is supported.</p>');
        }
        if (!codeChallenge || codeChallengeMethod !== 'S256') {
          return sendHtml(res, 400, '<h1>PKCE Required</h1><p>code_challenge and code_challenge_method=S256 are required.</p>');
        }

        const client = await auth.resolveClient(clientId, redirectUri);
        if (client.error) {
          return sendHtml(res, 400, `<h1>Invalid OAuth Client</h1><p>${client.error}</p>`);
        }

        const hiddenParams = {
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: responseType,
          state,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod,
          resource,
          scope,
        };
        const redirectHost = new URL(redirectUri).host;

        if (method === 'GET') {
          return sendHtml(
            res,
            200,
            renderAuthorizeHtml({
              clientName: client.client_name,
              redirectHost,
              params: hiddenParams,
            }),
          );
        }

        const ip = getClientIp(req);
        if (auth.isRateLimited(ip)) {
          return sendHtml(
            res,
            429,
            renderAuthorizeHtml({
              clientName: client.client_name,
              redirectHost,
              params: hiddenParams,
              errorMessage: '尝试次数过多，请一分钟后再试。',
            }),
          );
        }

        const accessKey = String(form.access_key || '');
        if (!auth.verifyRawToken(accessKey)) {
          auth.recordFailure(ip);
          return sendHtml(
            res,
            401,
            renderAuthorizeHtml({
              clientName: client.client_name,
              redirectHost,
              params: hiddenParams,
              errorMessage: '访问密钥不正确，请检查后重试。',
            }),
          );
        }

        auth.clearFailures(ip);
        const code = auth.issueAuthCode({
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          resource,
        });
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        if (state) target.searchParams.set('state', state);
        res.writeHead(303, {
          Location: target.href,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        });
        res.end();
        return;
      }

      if (pathname === '/oauth/token' && method === 'POST') {
        const params = await readFormOrJson(req);
        const result = auth.exchangeToken(params);
        if (result.error) {
          return sendJson(res, 400, result, { 'Access-Control-Allow-Origin': '*' });
        }
        return sendJson(res, 200, result, { 'Access-Control-Allow-Origin': '*' });
      }

      // Guardrail: never accept secrets in URL query parameters
      if (url.searchParams.has('token') || url.searchParams.has('access_token')) {
        return sendJson(res, 400, {
          error: 'TOKEN_IN_URL_FORBIDDEN',
          message: 'Never pass tokens in URL query parameters. Use Authorization: Bearer header or OAuth.',
        });
      }

      // Everything below requires valid Bearer token or OAuth access token
      if (!auth.isAuthorizedRequest(req)) {
        return sendJson(
          res,
          401,
          {
            error: 'UNAUTHORIZED',
            message: 'Valid Authorization: Bearer <token> or OAuth access token required.',
          },
          {
            'WWW-Authenticate': `Bearer realm="agora", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
          },
        );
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
          const payload = await readJsonValue(req, { allowArray: true });
          const result = handleMcpPayload(store, payload);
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
        const full = url.searchParams.get('full') === '1' || url.searchParams.get('full') === 'true';
        const payload = {
          protocol_notice: PROTOCOL_NOTICE,
          rules: ENTER_RULES,
        };
        if (full) payload.full_guide_md = FULL_GUIDE_MD;
        return sendJson(res, 200, payload);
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
          const body = await readJsonValue(req);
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
          const body = await readJsonValue(req);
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
          const body = await readJsonValue(req);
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
          const body = await readJsonValue(req);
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
          include_summary: includeSummaryRaw === null ? undefined : includeSummaryRaw !== 'false',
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
          const body = await readJsonValue(req);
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
        const body = await readJsonValue(req);
        const { deduplicated, ...checkpoint } = store.recordCheckpoint({
          ...body,
          project_id: pid,
          topic_id: tid,
        });
        return sendJson(res, deduplicated ? 200 : 201, { checkpoint, deduplicated });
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

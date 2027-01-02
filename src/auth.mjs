import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { credentialHash } from './oauth.mjs';
import {
  InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTargetError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';

const random = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest();
const minute = 60_000;
const day = 1440 * minute;
const local = new Set(['localhost', '127.0.0.1', '[::1]']);

function validUrl(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw) || /[\s\\#]/.test(raw)) return false;
  const u = new URL(raw);
  return !(u.username || u.password) &&
    (u.protocol === 'https:' || (u.protocol === 'http:' && local.has(u.hostname)));
}

export function siteOrigin(raw) {
  if (!validUrl(raw) || new URL(raw).pathname !== '/' || raw.includes('?')) {
    throw new Error('AGORA_PUBLIC_URL must be an HTTPS origin or a loopback HTTP origin.');
  }
  return new URL(raw).origin;
}

// Bounded process-local state for consent, codes, browser sessions and failures.
function temporary(now, max = 512) {
  const entries = new Map();
  function get(key) {
    const entry = entries.get(key);
    if (entry?.until > now()) return entry.value;
    entries.delete(key);
  }
  return {
    get,
    set(key, value, ttl) {
      for (const id of entries.keys()) get(id);
      if (entries.size >= max) entries.delete(entries.keys().next().value);
      entries.set(key, { value, until: now() + ttl });
    },
    remove(key) { entries.delete(key); },
  };
}

function escape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function consent(id, grant, failed = false) {
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>授权连接 · Agora</title><link rel="stylesheet" href="/room.css">
    <main class="card narrow"><div class="brand">Agora</div><h1>允许助手连接会议室？</h1>
    <p>此应用将能读取所有项目、发表意见和维护议题。仅在你主动发起连接并认识以下回调地址时继续。</p>
    <p>应用自报名称 · ${escape(grant.name)}</p><code>${escape(grant.redirectUri)}</code>
    <form method="post" action="/consent"><input type="hidden" name="request" value="${id}">
    <label>会议室密码<input type="password" name="password" required autocomplete="current-password"></label>
    ${failed ? '<p role="alert">密码不正确，请重试。</p>' : ''}
    <button type="submit">允许连接</button> <button class="secondary" name="deny" value="yes" formnovalidate>拒绝</button>
    </form></main></html>`;
}

export function access({ tokens = [], now = Date.now, oauth } = {}, origin) {
  if (!oauth) throw new Error('OAuth requires the Agora SQLite store.');
  const passwords = tokens.map(t => t.trim()).filter(Boolean);
  const hashes = passwords.map(digest);
  if (!hashes.length) throw new Error('Configure AGORA_TOKEN, AGORA_TOKENS or AGORA_TOKEN_FILE.');
  // Keep issued credentials distinguishable without reserving any existing password.
  let accessPrefix = 'agora_at_';
  while (passwords.some(value => value.startsWith(accessPrefix))) accessPrefix += '_';
  const pending = temporary(now), codes = temporary(now);
  const sessions = temporary(now);
  const failures = temporary(now);
  const resource = origin + '/mcp';
  const cookieName = origin.startsWith('https:') ? '__Host-agora' : 'agora';
  const cookieFlags = '; HttpOnly; SameSite=Strict; Path=/' + (origin.startsWith('https:') ? '; Secure' : '');
  const cookieId = req => req.headers.cookie?.split(/;\s*/).find(s => s.startsWith(cookieName + '='))?.slice(cookieName.length + 1);

  function password(req, value) {
    const ip = req.socket.remoteAddress;
    const count = failures.get(ip) ?? 0;
    if (count >= 10) return 429;
    const supplied = digest(typeof value === 'string' ? value : '');
    if (hashes.some(h => timingSafeEqual(h, supplied))) {
      failures.remove(ip);
      return 200;
    }
    failures.set(ip, count + 1, minute);
    return 401;
  }

  function grantFor(client, code) {
    const grant = codes.get(code);
    if (!grant || grant.clientId !== client.client_id) throw new InvalidGrantError('Unknown or expired code.');
    return grant;
  }
  function checkTarget(target, scopes = []) {
    if (target && target.href !== resource) throw new InvalidTargetError('Use the Agora MCP URL.');
    if (scopes.some(s => s && s !== 'agora' && s !== 'offline_access')) throw new InvalidScopeError('Unsupported scope.');
  }
  const pair = () => ({ access_token: accessPrefix + random(), refresh_token: random() });
  const receipt = (issued, scopes) => ({ ...issued, token_type: 'Bearer', expires_in: 3600, scope: scopes.join(' ') });

  const provider = {
    clientsStore: {
      getClient: id => oauth.getClient(id, resource),
      registerClient(client) {
        const redirects = client.redirect_uris;
        if (!redirects.length || redirects.length > 10 || redirects.some(u => !validUrl(u) || u.length > 2048)) {
          throw new InvalidClientMetadataError('Register 1–10 HTTPS or loopback callback URLs.');
        }
        const method = client.token_endpoint_auth_method ?? 'client_secret_post';
        if (!['none', 'client_secret_post'].includes(method)) throw new InvalidClientMetadataError('Unsupported client authentication.');
        return oauth.registerClient(client, resource, now());
      },
    },
    authorize(client, params, res) {
      checkTarget(params.resource, params.scopes);
      if (!validUrl(params.redirectUri) || !/^[\w-]{43}$/.test(params.codeChallenge)) {
        throw new InvalidRequestError('Use a valid callback and S256 challenge.');
      }
      oauth.protectAuthorization(client.client_id, resource, client.generation, now());
      const id = random();
      const grant = { ...params, clientId: client.client_id, generation: client.generation, name: client.client_name || 'MCP client' };
      pending.set(id, grant, 5 * minute);
      res.type('html').send(consent(id, grant));
    },
    challengeForAuthorizationCode(client, code) {
      return grantFor(client, code).codeChallenge;
    },
    // SDK checks PKCE asynchronously. Recheck and consume atomically after that await.
    exchangeAuthorizationCode(client, code, _verifier, redirect, target) {
      const grant = grantFor(client, code);
      checkTarget(target);
      if (grant.redirectUri !== redirect) throw new InvalidGrantError('Callback mismatch.');
      const issued = pair(), scopes = grant.scopes.length ? grant.scopes : ['agora'];
      oauth.issue(client.client_id, resource, grant.generation, issued, scopes, now());
      codes.remove(code);
      return receipt(issued, scopes);
    },
    exchangeRefreshToken(client, token, scopes, target) {
      checkTarget(target, scopes);
      const issued = pair();
      const granted = oauth.rotate(client.client_id, resource, token, issued, scopes, now());
      return receipt(issued, granted);
    },
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('query parser', 'simple');
  app.post('/consent', express.urlencoded({ extended: false, limit: '8kb', inflate: false }), (req, res) => {
    const id = req.body?.request;
    const grant = pending.get(id);
    if (!grant) return res.status(400).send('本次请求已失效，请从客户端重新连接。');
    const callback = new URL(grant.redirectUri);
    if (grant.state) callback.searchParams.set('state', grant.state);
    if (req.body.deny) callback.searchParams.set('error', 'access_denied');
    else {
      const status = password(req, req.body.password);
      if (status === 429) return res.status(429).send('尝试过多，请一分钟后再试。');
      if (status !== 200) return res.status(status).type('html').send(consent(id, grant, true));
      oauth.protectAuthorization(grant.clientId, resource, grant.generation, now(), 2 * minute);
      const code = random();
      codes.set(code, grant, 2 * minute);
      callback.searchParams.set('code', code);
    }
    pending.remove(id);
    res.redirect(303, callback.href);
  });

  app.use('/token', express.urlencoded({ extended: false, inflate: false }), (req, res, next) => {
    // This is the only client-secret-authenticated endpoint. Store a hash, and
    // let the SDK compare the same representation without retaining raw secrets.
    if (typeof req.body?.client_secret === 'string') req.body.client_secret = credentialHash(req.body.client_secret);
    if (req.body?.grant_type === 'authorization_code' && !/^[A-Za-z0-9._~-]{43,128}$/.test(req.body.code_verifier ?? '')) {
      return res.status(400).json({ error: 'invalid_grant', error_description: 'Invalid PKCE verifier.' });
    }
    next();
  });
  app.use(mcpAuthRouter({
    provider, issuerUrl: new URL(origin), resourceServerUrl: new URL(resource),
    scopesSupported: ['agora', 'offline_access'], resourceName: 'Agora',
    serviceDocumentationUrl: new URL('/llms.txt', origin),
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
  }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(err.status === 413 ? 413 : 400).json({ error: 'invalid_request' });
  });

  return {
    origin, app, password,
    challenge: 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp", scope="agora"',
    login(req, res) {
      const id = random();
      sessions.remove(cookieId(req));
      sessions.set(id, true, 7 * day);
      res.setHeader('Set-Cookie', cookieName + '=' + id + '; Max-Age=604800' + cookieFlags);
    },
    logout(req, res) {
      sessions.remove(cookieId(req));
      res.setHeader('Set-Cookie', cookieName + '=; Max-Age=0' + cookieFlags);
    },
    authorize(req, path) {
      const header = req.headers.authorization;
      if (!header && path.startsWith('/api/v1/') && sessions.get(cookieId(req))) {
        if (req.method !== 'GET' && req.headers.origin !== origin) return 403;
        return 200;
      }
      const value = /^Bearer +([^\s]+)$/i.exec(header ?? '')?.[1];
      if (!value) return 401;
      const issuedShape = /^agora_at_+[A-Za-z0-9_-]{43}$/.test(value) && !hashes.some(h => timingSafeEqual(h, digest(value)));
      if (value.startsWith(accessPrefix) || issuedShape) return path === '/mcp' && oauth.hasAccess(value, resource, now()) ? 200 : 401;
      return password(req, value);
    },
  };
}

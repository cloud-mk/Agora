import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const AUTH_CODE_TTL_SEC = 180;
const ACCESS_TOKEN_TTL_SEC = 12 * 3600; // 12h
const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 3600; // 30d
const MAX_FAILED_AUTH_PER_MIN = 8;

const KNOWN_CIMD_CLIENTS = new Map([
  [
    'https://antigravity.google/oauth/client-metadata.json',
    {
      client_id: 'https://antigravity.google/oauth/client-metadata.json',
      client_name: 'Google Antigravity',
      redirect_uris: ['https://antigravity.google/oauth-callback'],
    },
  ],
]);

function sha256Buf(str) {
  return createHash('sha256').update(str, 'utf8').digest();
}

function sha256Base64Url(str) {
  return createHash('sha256').update(str, 'utf8').digest('base64url');
}

function deriveOAuthKey(tokenDigest) {
  return createHmac('sha256', tokenDigest).update('agora-oauth-v1').digest();
}

function tokenFingerprint(tokenDigest) {
  return tokenDigest.subarray(0, 6).toString('hex');
}

function hmacSign(key, payloadB64) {
  return createHmac('sha256', key).update(payloadB64).digest('base64url');
}

function safeEqualStr(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function encodeSigned(prefix, key, obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const sig = hmacSign(key, payload);
  return `${prefix}${payload}.${sig}`;
}

function decodeSigned(prefix, key, raw) {
  if (typeof raw !== 'string' || !raw.startsWith(prefix)) return null;
  const rest = raw.slice(prefix.length);
  const dot = rest.indexOf('.');
  if (dot <= 0) return null;
  const payload = rest.slice(0, dot);
  const sig = rest.slice(dot + 1);
  const expected = hmacSign(key, payload);
  if (!safeEqualStr(sig, expected)) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function isValidRedirectUri(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 512) return false;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
  ) {
    return true;
  }
  return false;
}

export function deriveRequestOrigin(req) {
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto =
    typeof protoHeader === 'string' && protoHeader.split(',')[0].trim() === 'https'
      ? 'https'
      : req.socket?.encrypted
        ? 'https'
        : 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1';
  return `${proto}://${String(host).split(',')[0].trim()}`;
}

function isPublicHostname(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const parts = h.split('.').map(Number);
    if (
      parts[0] === 0 ||
      parts[0] === 10 ||
      parts[0] === 127 ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168)
    ) {
      return false;
    }
  }
  if (h.startsWith('[') && (h === '[::1]' || h.startsWith('[fc') || h.startsWith('[fd') || h.startsWith('[fe80:'))) {
    return false;
  }
  return true;
}

export function createAuthManager(tokens = [], { fetchImpl = fetch } = {}) {
  const entries = (tokens || [])
    .map((t) => String(t).trim())
    .filter((t) => t.length > 0)
    .map((t) => {
      const digest = sha256Buf(t);
      return {
        digest,
        fp: tokenFingerprint(digest),
        oauthKey: deriveOAuthKey(digest),
      };
    });

  if (entries.length === 0) {
    throw new Error('At least one Bearer token is required to start the Agora server.');
  }

  const primary = entries[0];
  const consumedCodeNonces = new Map(); // nonce -> expiresAtSec
  const failedAttempts = new Map(); // ip -> number[]

  function cleanupMaps(nowSec) {
    if (consumedCodeNonces.size > 500) {
      for (const [k, exp] of consumedCodeNonces) {
        if (exp <= nowSec) consumedCodeNonces.delete(k);
      }
    }
  }

  function verifyRawToken(rawToken) {
    if (typeof rawToken !== 'string') return false;
    const trimmed = rawToken.trim();
    if (!trimmed) return false;
    const providedDigest = sha256Buf(trimmed);
    let match = false;
    for (const entry of entries) {
      if (timingSafeEqual(providedDigest, entry.digest)) {
        match = true;
      }
    }
    return match;
  }

  function verifySignedToken(prefix, rawToken) {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const entry of entries) {
      const data = decodeSigned(prefix, entry.oauthKey, rawToken);
      if (data && data.fp === entry.fp && Number.isInteger(data.exp) && data.exp > nowSec) {
        return { data, entry };
      }
    }
    return null;
  }

  function isRateLimited(ip) {
    const key = ip || 'unknown';
    const now = Date.now();
    const recent = (failedAttempts.get(key) || []).filter((t) => now - t < 60_000);
    failedAttempts.set(key, recent);
    return recent.length >= MAX_FAILED_AUTH_PER_MIN;
  }

  function recordFailure(ip) {
    const key = ip || 'unknown';
    const now = Date.now();
    const recent = (failedAttempts.get(key) || []).filter((t) => now - t < 60_000);
    recent.push(now);
    failedAttempts.set(key, recent);
  }

  function clearFailures(ip) {
    failedAttempts.delete(ip || 'unknown');
  }

  function isAuthorizedRequest(req) {
    const header = req.headers.authorization;
    if (!header || typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return false;
    }
    const provided = header.slice(7).trim();
    if (!provided) return false;
    if (provided.startsWith('ag_at_')) {
      return Boolean(verifySignedToken('ag_at_', provided));
    }
    return verifyRawToken(provided);
  }

  function getProtectedResourceMetadata(origin) {
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
    };
  }

  function getAuthorizationServerMetadata(origin) {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      code_challenges_supported: true,
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
    };
  }

  function registerClient(body = {}) {
    const rawUris = body.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 10) {
      return { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array (max 10).' };
    }
    const redirectUris = [];
    for (const uri of rawUris) {
      if (!isValidRedirectUri(uri)) {
        return { error: 'invalid_redirect_uri', error_description: 'Redirect URIs must use https:// or loopback http:// without fragments.' };
      }
      redirectUris.push(uri);
    }
    const clientName =
      typeof body.client_name === 'string' && body.client_name.trim()
        ? body.client_name.trim().slice(0, 80)
        : 'MCP Client';
    const issuedAt = Math.floor(Date.now() / 1000);
    const clientId = encodeSigned('ag_cid_', primary.oauthKey, {
      n: clientName,
      r: redirectUris,
      fp: primary.fp,
      t: issuedAt,
    });
    return {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_id_issued_at: issuedAt,
    };
  }

  async function resolveClient(clientId, redirectUri) {
    if (typeof clientId !== 'string' || !clientId.trim()) {
      return { error: 'Missing client_id.' };
    }
    const cid = clientId.trim();

    // 1. Stateless DCR client_id
    if (cid.startsWith('ag_cid_')) {
      for (const entry of entries) {
        const data = decodeSigned('ag_cid_', entry.oauthKey, cid);
        if (data && data.fp === entry.fp && Array.isArray(data.r)) {
          if (!data.r.includes(redirectUri)) {
            return { error: 'redirect_uri does not match registered client.' };
          }
          return { client_id: cid, client_name: data.n || 'MCP Client', redirect_uris: data.r };
        }
      }
      return { error: 'Invalid or expired client_id.' };
    }

    // 2. Known CIMD client (e.g. Google Antigravity)
    if (KNOWN_CIMD_CLIENTS.has(cid)) {
      const known = KNOWN_CIMD_CLIENTS.get(cid);
      if (!known.redirect_uris.includes(redirectUri)) {
        return { error: 'redirect_uri not allowed for this CIMD client.' };
      }
      return known;
    }

    // 3. Dynamic HTTPS CIMD metadata fetch (with basic SSRF guards)
    if (cid.startsWith('https://')) {
      let cimdUrl;
      try {
        cimdUrl = new URL(cid);
      } catch {
        return { error: 'Invalid CIMD client_id URL.' };
      }
      if (cimdUrl.protocol !== 'https:' || (cimdUrl.port && cimdUrl.port !== '443') || !isPublicHostname(cimdUrl.hostname)) {
        return { error: 'Unsupported CIMD client_id host.' };
      }
      try {
        const resp = await fetchImpl(cimdUrl.href, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
          headers: { Accept: 'application/json' },
        });
        if (!resp.ok) return { error: 'Failed to fetch CIMD metadata document.' };
        const meta = await resp.json();
        if (meta.client_id !== cid || !Array.isArray(meta.redirect_uris)) {
          return { error: 'Invalid CIMD metadata document.' };
        }
        if (!meta.redirect_uris.includes(redirectUri)) {
          return { error: 'redirect_uri not listed in CIMD metadata.' };
        }
        return {
          client_id: cid,
          client_name: typeof meta.client_name === 'string' ? meta.client_name.slice(0, 80) : cimdUrl.hostname,
          redirect_uris: meta.redirect_uris,
        };
      } catch {
        return { error: 'Unable to validate CIMD client metadata.' };
      }
    }

    // 4. Built-in public loopback CLI client
    if (cid === 'agora-public' && isValidRedirectUri(redirectUri)) {
      const url = new URL(redirectUri);
      if (
        url.hostname === '127.0.0.1' ||
        url.hostname === 'localhost' ||
        redirectUri === 'https://antigravity.google/oauth-callback' ||
        redirectUri === 'https://antigravity.google.com/oauth/callback'
      ) {
        return { client_id: cid, client_name: 'Agora Client', redirect_uris: [redirectUri] };
      }
    }

    return { error: 'Unknown client_id. Register via /oauth/register or use CIMD.' };
  }

  function issueAuthCode({ client_id, redirect_uri, code_challenge, resource = '' }) {
    const nowSec = Math.floor(Date.now() / 1000);
    const nonce = randomBytes(16).toString('hex');
    return encodeSigned('ag_code_', primary.oauthKey, {
      c: client_id,
      r: redirect_uri,
      cc: code_challenge,
      res: resource,
      n: nonce,
      fp: primary.fp,
      exp: nowSec + AUTH_CODE_TTL_SEC,
    });
  }

  function mintTokenPair(clientId, resource = '', entry = primary) {
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = encodeSigned('ag_at_', entry.oauthKey, {
      c: clientId,
      res: resource,
      fp: entry.fp,
      exp: nowSec + ACCESS_TOKEN_TTL_SEC,
    });
    const refreshToken = encodeSigned('ag_rt_', entry.oauthKey, {
      c: clientId,
      res: resource,
      fp: entry.fp,
      exp: nowSec + REFRESH_TOKEN_TTL_SEC,
    });
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
    };
  }

  function exchangeToken(params = {}) {
    const grantType = params.grant_type;
    const nowSec = Math.floor(Date.now() / 1000);
    cleanupMaps(nowSec);

    if (grantType === 'authorization_code') {
      const code = params.code;
      const clientId = params.client_id;
      const redirectUri = params.redirect_uri;
      const codeVerifier = params.code_verifier;
      if (!code || !clientId || !redirectUri || !codeVerifier) {
        return { error: 'invalid_request', error_description: 'Missing required token parameters.' };
      }
      const verified = verifySignedToken('ag_code_', code);
      if (!verified) {
        return { error: 'invalid_grant', error_description: 'Authorization code is invalid or expired.' };
      }
      const { data, entry } = verified;
      if (data.c !== clientId || data.r !== redirectUri) {
        return { error: 'invalid_grant', error_description: 'Client or redirect_uri mismatch.' };
      }
      if (consumedCodeNonces.has(data.n)) {
        return { error: 'invalid_grant', error_description: 'Authorization code has already been used.' };
      }
      const computedChallenge = sha256Base64Url(String(codeVerifier));
      if (!safeEqualStr(computedChallenge, String(data.cc || ''))) {
        return { error: 'invalid_grant', error_description: 'PKCE code_verifier verification failed.' };
      }
      consumedCodeNonces.set(data.n, data.exp);
      return mintTokenPair(clientId, data.res || '', entry);
    }

    if (grantType === 'refresh_token') {
      const refreshToken = params.refresh_token;
      const clientId = params.client_id;
      if (!refreshToken) {
        return { error: 'invalid_request', error_description: 'Missing refresh_token.' };
      }
      const verified = verifySignedToken('ag_rt_', refreshToken);
      if (!verified) {
        return { error: 'invalid_grant', error_description: 'Refresh token is invalid or expired.' };
      }
      const { data, entry } = verified;
      if (clientId && data.c !== clientId) {
        return { error: 'invalid_grant', error_description: 'Client mismatch.' };
      }
      return mintTokenPair(data.c, data.res || '', entry);
    }

    return { error: 'unsupported_grant_type', error_description: 'Supported grants: authorization_code, refresh_token.' };
  }

  return {
    verifyRawToken,
    isAuthorizedRequest,
    isRateLimited,
    recordFailure,
    clearFailures,
    getProtectedResourceMetadata,
    getAuthorizationServerMetadata,
    registerClient,
    resolveClient,
    issueAuthCode,
    exchangeToken,
  };
}

import { createRemoteJWKSet, jwtVerify } from 'jose';
import { createHash, timingSafeEqual } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest();

function https(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected an HTTPS URL without credentials, query or fragment.');
  }
  return url;
}

// Use an existing authorization server. No password handling, DCR, refresh tokens or accounts here.
export function access({ tokens = [], publicUrl, issuer, jwksUrl, subject }, verificationKey) {
  const hashes = tokens.map(t => t.trim()).filter(Boolean).map(digest);
  const origin = publicUrl && https(publicUrl).origin;
  if (origin && https(publicUrl).pathname !== '/') throw new Error('Configure the site origin only.');
  if (issuer || jwksUrl || subject) {
    if (!issuer || !jwksUrl || !subject || !origin) throw new Error('Incomplete Agora OAuth configuration.');
    https(issuer);
  } else if (!hashes.length) {
    throw new Error('Configure Agora credentials before starting.');
  }
  const keys = issuer && (verificationKey ?? createRemoteJWKSet(https(jwksUrl)));
  const metadata = issuer && {
    resource: origin + '/mcp', authorization_servers: [issuer],
    scopes_supported: ['agora'], bearer_methods_supported: ['header'],
  };
  return {
    origin, metadata, hasStaticToken: hashes.length > 0,
    challenge: metadata
      ? 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp", scope="agora"'
      : 'Bearer realm="Agora"',
    async accepts(header, path) {
      const token = /^Bearer ([^\s]+)$/i.exec(header ?? '')?.[1];
      if (!token) return false;
      const provided = digest(token);
      if (hashes.some(hash => timingSafeEqual(hash, provided))) return true;
      if (!keys || path !== '/mcp') return false;
      try {
        const { payload } = await jwtVerify(token, keys, {
          algorithms: ['RS256', 'ES256'], issuer, audience: metadata.resource, subject,
          requiredClaims: ['exp', 'scope'],
        });
        return typeof payload.scope === 'string' && payload.scope.split(' ').includes('agora');
      } catch {
        return false;
      }
    },
  };
}

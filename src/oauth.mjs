import { createHash } from 'node:crypto';
import { InvalidGrantError, InvalidScopeError, InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

const day = 86_400_000;
export const credentialHash = value => createHash('sha256').update(value).digest('hex');

// Only long-lived OAuth state lives here. Consent, codes, browser sessions and
// password retry counters remain short-lived and process-local.
export function openOAuthStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      id TEXT PRIMARY KEY, metadata TEXT NOT NULL, resource TEXT NOT NULL,
      created_at INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS oauth_grants (
      refresh_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
      access_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL,
      access_until INTEGER NOT NULL, refresh_until INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_grants_client ON oauth_grants(client_id);
  `);
  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  function clientRow(id, resource) {
    return db.prepare('SELECT * FROM oauth_clients WHERE id=? AND resource=?').get(id, resource);
  }
  function prune(now) {
    db.prepare('DELETE FROM oauth_grants WHERE refresh_until <= ?').run(now);
    db.prepare(`DELETE FROM oauth_clients WHERE created_at <= ? AND NOT EXISTS
      (SELECT 1 FROM oauth_grants g WHERE g.client_id=oauth_clients.id)`).run(now - 30 * day);
  }
  function insert(clientId, pair, scopes, now) {
    db.prepare(`INSERT INTO oauth_grants(refresh_hash,client_id,access_hash,scopes,access_until,refresh_until)
      VALUES(?,?,?,?,?,?)`).run(credentialHash(pair.refresh_token), clientId, credentialHash(pair.access_token),
      JSON.stringify(scopes), now + 3_600_000, now + 180 * day);
  }
  return {
    getClient(id, resource) {
      const row = clientRow(id, resource);
      return row ? { ...JSON.parse(row.metadata), generation: row.generation } : undefined;
    },
    registerClient(client, resource, now) {
      return atomic(() => {
        prune(now);
        if (db.prepare('SELECT count(*) AS n FROM oauth_clients').get().n >= 512) {
          throw new InvalidClientMetadataError('Client capacity reached. Reuse an existing client; inactive registrations are cleaned after 30 days.');
        }
        // SDK registration returns the original secret once. The token endpoint
        // normalizes supplied secrets to this representation before SDK auth.
        const metadata = { ...client, ...(client.client_secret ? { client_secret: credentialHash(client.client_secret) } : {}) };
        db.prepare('INSERT INTO oauth_clients(id,metadata,resource,created_at) VALUES(?,?,?,?)')
          .run(client.client_id, JSON.stringify(metadata), resource, now);
        return client;
      });
    },
    issue(clientId, resource, generation, pair, scopes, now) {
      return atomic(() => {
        if (clientRow(clientId, resource)?.generation !== generation) throw new InvalidGrantError('Client authorization was revoked. Start authorization again.');
        db.prepare('DELETE FROM oauth_grants WHERE refresh_until <= ?').run(now);
        insert(clientId, pair, scopes, now);
      });
    },
    rotate(clientId, resource, token, pair, requestedScopes, now) {
      return atomic(() => {
        if (!clientRow(clientId, resource)) throw new InvalidGrantError('Unknown client.');
        const grant = db.prepare('SELECT * FROM oauth_grants WHERE refresh_hash=? AND client_id=? AND refresh_until>?')
          .get(credentialHash(token), clientId, now);
        if (!grant) throw new InvalidGrantError('Refresh token expired or already used.');
        const oldScopes = JSON.parse(grant.scopes);
        if (requestedScopes?.some(s => !oldScopes.includes(s))) throw new InvalidScopeError('Scope cannot be expanded.');
        const scopes = requestedScopes ?? oldScopes;
        db.prepare('DELETE FROM oauth_grants WHERE refresh_hash=?').run(grant.refresh_hash);
        insert(clientId, pair, scopes, now);
        return scopes;
      });
    },
    hasAccess(token, resource, now) {
      return !!db.prepare(`SELECT 1 FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id
        WHERE g.access_hash=? AND g.access_until>? AND c.resource=?`).get(credentialHash(token), now, resource);
    },
    listClients(now = Date.now()) {
      return db.prepare(`SELECT c.id AS client_id, json_extract(c.metadata,'$.client_name') AS client_name,
        c.resource, c.created_at, count(g.refresh_hash) AS active_grants, max(g.refresh_until) AS refresh_until
        FROM oauth_clients c LEFT JOIN oauth_grants g ON g.client_id=c.id AND g.refresh_until>?
        GROUP BY c.id ORDER BY c.created_at,c.id`).all(now);
    },
    revokeClient(id) {
      return atomic(() => {
        const changed = db.prepare('UPDATE oauth_clients SET generation=generation+1 WHERE id=?').run(id).changes;
        const grants = db.prepare('DELETE FROM oauth_grants WHERE client_id=?').run(id).changes;
        return { client_id: id, revoked: changed > 0, revoked_grants: grants };
      });
    },
  };
}

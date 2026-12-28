import { readFileSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { check, checkText, Fault, fault, hash, order, slots } from './contracts.mjs';
import { payloadFor, validateBody } from './prompts.mjs';

const positive = n => Number.isSafeInteger(n) && n > 0;
const retryable = new Set(['HTTP_408', 'HTTP_429', 'HTTP_5XX', 'NETWORK', 'INVALID_RESPONSE']);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const roomMatches = (item, t) => item?.project_id === t.project_id && item.topic_id === t.topic_id;

// Windows mode bits do not describe a file's ACL. Only the trusted system
// utility receives the path via stdin. No meeting text or credential is passed.
function privateFile(path, stat) {
  if (process.platform !== 'win32') return stat.uid === process.getuid() && !(stat.mode & 0o077);
  const script = [
    "$ErrorActionPreference='Stop'",
    '$path=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))',
    '$acl=[IO.File]::GetAccessControl($path)',
    "$trusted=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')",
    '$sid=[Security.Principal.SecurityIdentifier]',
    'if ($acl.GetOwner($sid).Value -notin $trusted) { exit 1 }',
    '$rules=$acl.GetAccessRules($true,$true,$sid)',
    'if ($rules.Count -eq 0) { exit 1 }',
    'foreach ($r in $rules) { if ($r.AccessControlType -eq 0 -and $r.IdentityReference.Value -notin $trusted) { exit 1 } }',
    'exit 0',
  ].join('\n');
  const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { input: Buffer.from(path).toString('base64') + '\n', windowsHide: true, shell: false, timeout: 5000,
      env: { SystemRoot: process.env.SystemRoot, AGORA_RT_CHILD: '1' } });
  return result.status === 0;
}

export function credential(site, home) {
  try {
    let value;
    if (site.tokenFile) {
      const path = resolve(home, site.tokenFile);
      const stat = lstatSync(path);
      check(stat.isFile() && stat.nlink === 1 && stat.size <= 8192 && privateFile(path, stat), 'UNSAFE_TOKEN_FILE');
      value = readFileSync(path, 'utf8');
    } else value = process.env[site.tokenEnv];
    const token = value?.trim();
    check(token && /^[\x21-\x7e]{1,8192}$/.test(token), 'TOKEN_REQUIRED');
    return token;
  } catch (e) { throw fault(e, 'TOKEN_REQUIRED'); }
}

function retryAfter(header) {
  if (!header) return {};
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isNaN(ms) ? {} : { retry_after_ms: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, ms)) };
}

async function responseBody(response) {
  const chunks = [];
  let bytes = 0;
  try {
    for await (const part of response.body) {
      bytes += part.byteLength;
      check(bytes <= 4194304, 'RESPONSE_LIMIT');
      chunks.push(part);
    }
    return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (e) { throw fault(e, 'INVALID_RESPONSE'); }
}

function checkMeta(row, expected, t) {
  return roomMatches(row, t) && positive(row.id) && row.author_name === expected.author_name &&
    row.client_hint === expected.client_hint && same(row.reply_to_ids, expected.reply_to_ids);
}

export function agora({ target, site, token, signal, remaining, guard, fetchImpl = fetch }) {
  const project = '/api/v1/projects/' + target.project_id;
  const topic = project + '/topics/' + target.topic_id;
  async function request(path, { body, validate = data => data, before } = {}) {
    for (let attempt = 0; ; attempt++) {
      guard();
      if (before) await before();
      guard();
      const headers = { Authorization: 'Bearer ' + token };
      if (body) headers['Content-Type'] = 'application/json';
      const timeout = AbortSignal.timeout(Math.max(1, Math.min(15000, remaining())));
      try {
        const r = await fetchImpl(site.origin + path, { method: body ? 'POST' : 'GET', headers,
          body, redirect: 'error', signal: AbortSignal.any([signal, timeout]) });
        if (!r.ok) {
          let code = 'HTTP_' + r.status;
          if (r.status >= 500) code = 'HTTP_5XX';
          if (r.status === 409 || r.status === 400) {
            const error = (await responseBody(r).catch(() => null))?.error;
            if (['RETRY_CONFLICT', 'READ_ONLY', 'INVALID_REPLY_TARGET'].includes(error)) code = error;
          } else await r.body?.cancel();
          throw new Fault(code, r.status === 429 ? retryAfter(r.headers.get('retry-after')) : {});
        }
        check(body || r.status === 200, 'INVALID_RESPONSE');
        return validate(await responseBody(r), r.status);
      } catch (e) {
        guard();
        const error = fault(e, /redirect/i.test(e.cause?.message) ? 'REDIRECT' : 'NETWORK');
        if (attempt >= 2 || !retryable.has(error.code)) throw error;
        const delay = error.detail.retry_after_ms ?? (150 * (2 ** attempt) + randomInt(80));
        if (delay >= remaining()) throw error;
        await sleep(delay, undefined, { signal });
      }
    }
  }
  async function identity() {
    const { project: p } = (await request(project)) || {};
    const { topic: t } = (await request(topic)) || {};
    check(p?.id === target.project_id && t?.id === target.topic_id && t.project_id === p.id &&
      positive(p.created_at) && positive(t.created_at) && ['active', 'archived'].includes(p.status) &&
      ['open', 'closed'].includes(t.status), 'TARGET_MISMATCH');
    return { key: { origin: site.origin, project_id: p.id, topic_id: t.id,
      project_created_at: p.created_at, topic_created_at: t.created_at },
      writable: p.status === 'active' && t.status === 'open' };
  }
  async function exact(ids, code = 'MISSING_SOURCE') {
    if (!ids.length) return [];
    const data = await request(topic + '/messages?ids=' + ids.join(','));
    check(roomMatches(data, target) && same(data.missing_ids, []) && Array.isArray(data.messages) &&
      data.messages.length === ids.length, code);
    const rows = new Map(data.messages.map(m => [m?.id, m]));
    return ids.map(id => {
      const m = rows.get(id);
      check(roomMatches(m, target) && m.truncated === false && typeof m.body_md === 'string' &&
        m.full_bytes === Buffer.byteLength(m.body_md), code);
      return m;
    });
  }
  function post(body, before) {
    const expected = JSON.parse(body);
    return request(topic + '/messages', { body, before, validate(data, status) {
      const m = data?.message;
      check(m && positive(m.id) && typeof data.deduplicated === 'boolean' &&
        ['project_id', 'topic_id', 'author_name', 'client_hint', 'reply_to_ids', 'body_bytes']
          .every(k => Object.hasOwn(m, k)), 'INVALID_RESPONSE');
      check(status === (data.deduplicated ? 200 : 201) && checkMeta(m, expected, target) &&
        m.body_bytes === Buffer.byteLength(expected.body_md), 'RECEIPT_MISMATCH');
      return m.id;
    } });
  }
  return { identity, exact, post };
}

export async function publish({ run, remote, save, guard, secrets, phase }) {
  check(run.result && run.request.publish === 'all' && run.target, 'NOT_AUTHORISED');
  const ids = {};
  const target = run.request.target;
  const verify = async () => {
    const rows = await remote.exact(Object.values(ids), 'REMOTE_MISMATCH');
    Object.keys(ids).forEach((slot, i) => {
      const p = JSON.parse(run.outbox[slot].payload);
      check(checkMeta(rows[i], p, target) && rows[i].body_md === p.body_md, 'REMOTE_MISMATCH');
    });
  };
  const checkIdentity = async () => {
    const { key, writable } = await remote.identity();
    check(same(key, run.target), 'TARGET_MISMATCH');
    if (!writable && Object.keys(ids).length < order.length) {
      await verify();
      throw new Fault('READ_ONLY');
    }
  };

  // Validate every template before the first write, using maximum-width IDs.
  checkText(run.request.question, secrets);
  const example = Object.fromEntries(order.map((k, i) => [k, Number.MAX_SAFE_INTEGER - i]));
  for (const slot of slots) validateBody(slot, run.result[slot], secrets);
  for (const slot of order) {
    payloadFor(slot, run, example);
    const item = run.outbox[slot];
    if (!item) continue;
    check(item.digest === hash(item.payload) && item.payload === payloadFor(slot, run, ids), 'CORRUPT_OUTBOX');
    if (item.id != null) {
      check(positive(item.id) && !Object.values(ids).includes(item.id), 'CORRUPT_OUTBOX');
      ids[slot] = item.id;
    }
  }

  if (Object.keys(ids).length < order.length) {
    phase('publish');
    await checkIdentity();
    if (Object.keys(ids).length) await verify();
    for (const slot of order) {
      guard();
      if (ids[slot]) continue;
      if (!run.outbox[slot]) {
        const payload = payloadFor(slot, run, ids);
        run.outbox[slot] = { payload, digest: hash(payload), id: null, attempted: false };
        save();
      }
      const item = run.outbox[slot];
      // Every retry checks the incarnation again and uses the exact saved bytes.
      const id = await remote.post(item.payload, async () => {
        await checkIdentity();
        guard();
        if (!item.attempted) {
          item.attempted = true;
          save();
        }
      });
      check(!Object.values(ids).includes(id), 'RECEIPT_MISMATCH');
      guard();
      ids[slot] = item.id = id;
      run.publication = 'partial';
      save();
    }
  }
  run.publication = 'verifying';
  phase('verify');
  await checkIdentity();
  await verify();
  guard();
  run.publication = 'verified';
}

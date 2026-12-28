import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, Fault, fault } from './contracts.mjs';

const windows = process.platform === 'win32';
const allowed = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'USERPROFILE', 'APPDATA',
  'LOCALAPPDATA', 'HOME', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY']);

export function childEnv(seat, cwd, blocked = []) {
  const env = {};
  const omit = new Set(blocked.map(key => key.toUpperCase()));
  for (const [k, v] of Object.entries(process.env)) {
    const name = k.toUpperCase();
    const vendorHome = (seat === 'hermes' && name === 'HERMES_HOME') ||
      (seat === 'codex' && name === 'CODEX_HOME');
    if ((!allowed.has(name) && !vendorHome) || omit.has(name)) continue;
    if (name.endsWith('_PROXY') && v.includes('@')) continue;
    env[k] = v;
  }
  if (seat === 'hermes') Object.assign(env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
    HERMES_SAFE_MODE: '1', HERMES_IGNORE_USER_CONFIG: '1', HERMES_IGNORE_RULES: '1' });
  return { ...env, TEMP: cwd, TMP: cwd, TMPDIR: cwd, AGORA_RT_CHILD: '1' };
}

export async function temporary(base, work) {
  const root = base || tmpdir();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const cwd = mkdtempSync(join(root, 'agora-rt-'));
  try { return await work(cwd); }
  finally {
    try { rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }); }
    catch { throw new Fault('CLEANUP_UNCERTAIN'); }
  }
}

// Only target a child owned by this invocation. Never look up an old PID from disk.
function stopTree(child) {
  if (!child.pid) return true;
  if (windows) {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    const result = spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false,
        env: { SystemRoot: process.env.SystemRoot, AGORA_RT_CHILD: '1' }, stdio: 'ignore', timeout: 4000 });
    if (result.status === 0) return true;
    child.kill();
    return false;
  }
  try { process.kill(-child.pid, 'SIGKILL'); return true; }
  catch (e) { return e.code === 'ESRCH'; }
}

export function classifyError(text, fallback = 'PROCESS_FAILED') {
  if (/model.{0,60}(?:not found|not available|invalid|unsupported|not supported)|invalid.{0,10}model/i.test(text))
    return new Fault('MODEL_UNAVAILABLE');
  if (/quota|rate.limit|too many requests|usage.limit|\b429\b/i.test(text)) {
    const seconds = /retry[-_ ]after[=: ]+(\d{1,7})\b/i.exec(text)?.[1];
    return new Fault('QUOTA', seconds ? { retry_after_ms: Number(seconds) * 1000 } : {});
  }
  if (/\b401\b|not logged in|unauthorized|login required|authentication failed/i.test(text))
    return new Fault('LOGIN_REQUIRED');
  return new Fault(fallback);
}

// A protocol consumes only complete JSON lines. It can withhold stdin until it
// sees a safe init, and cannot resolve a call until process AND pipes close.
export function capture(spec, { cwd, seat, blocked, signal, timeoutMs, beforeSpawn }) {
  const env = childEnv(seat, cwd, blocked);
  signal?.throwIfAborted();
  check(timeoutMs > 0, 'BUDGET_EXHAUSTED');
  beforeSpawn?.();
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(spec.exe, spec.args, { cwd, env, shell: false, windowsHide: true,
        detached: !windows, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch { reject(new Fault('SPAWN_FAILED')); return; }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0, buffer = '', diagnostic = '', failure, killTimer, guardTimer, grace;
    let sent = false, finished = false;
    const abort = () => stop(fault(signal.reason, 'CANCELLED'));
    const timer = setTimeout(() => stop(new Fault('TIMEOUT')), timeoutMs);
    function finish(error, result) {
      if (finished) return;
      finished = true;
      for (const t of [timer, killTimer, guardTimer, grace]) clearTimeout(t);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(result);
    }
    function stop(e) {
      if (failure || finished) return;
      failure = e;
      // A malformed final line can race a normal exit. Let pipes finish
      // briefly before escalating, without ever sending a gated prompt.
      if (!sent) child.stdin.destroy();
      const escalate = () => {
        if (!stopTree(child)) failure = new Fault('CLEANUP_UNCERTAIN');
        killTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          child.stdin.destroy();
          child.unref();
          finish(new Fault('CLEANUP_UNCERTAIN'));
        }, 3000);
      };
      if (['CANCELLED', 'TIMEOUT', 'BUDGET_EXHAUSTED'].includes(e.code)) escalate();
      else grace = setTimeout(escalate, e.code === 'TOOL_USE' ? 35 : 100);
    }
    function send() {
      if (failure || sent || finished) return;
      clearTimeout(guardTimer);
      sent = true;
      child.stdin.end(spec.input ?? '');
    }
    function consume(line) {
      if (!line.trim()) return;
      check(Buffer.byteLength(line) <= 1048576, 'OUTPUT_LIMIT');
      const event = JSON.parse(line);
      check(event && typeof event === 'object' && !Array.isArray(event), 'PROTOCOL_ERROR');
      if (spec.protocol.event(event) === 'ready') send();
    }
    child.stdout.on('data', chunk => {
      if (failure) return;
      try {
        bytes += chunk.length;
        check(bytes <= 8388608, 'OUTPUT_LIMIT');
        buffer += decoder.decode(chunk, { stream: true });
        if (!spec.protocol) return;
        let end;
        while ((end = buffer.indexOf('\n')) !== -1) {
          consume(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
        }
        check(Buffer.byteLength(buffer) <= 1048576, 'OUTPUT_LIMIT');
      } catch (e) { stop(fault(e, 'PROTOCOL_ERROR')); }
    });
    child.stderr.on('data', chunk => {
      diagnostic = (diagnostic + chunk.toString('utf8')).slice(-8192);
    });
    child.on('error', () => stop(new Fault('SPAWN_FAILED')));
    for (const stream of [child.stdout, child.stderr, child.stdin]) {
      stream.on('error', e => stop(new Fault(e.code === 'EPIPE' ? 'EPIPE' : 'PIPE_ERROR')));
    }
    child.once('close', (code, sig) => {
      if (failure) return finish(failure);
      try {
        if (code !== 0 || sig) throw classifyError(diagnostic);
        check(sent && child.stdin.writableFinished && child.stdout.readableEnded &&
          child.stderr.readableEnded, 'TRUNCATED_STREAM');
        buffer += decoder.decode();
        if (spec.protocol) {
          consume(buffer);
          finish(null, spec.protocol.final());
        } else finish(null, buffer);
      } catch (e) { finish(fault(e, 'PROTOCOL_ERROR')); }
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else if (spec.waitForInit) guardTimer = setTimeout(() => stop(new Fault('UNSAFE_PROFILE')), 10000);
    else send();
  });
}

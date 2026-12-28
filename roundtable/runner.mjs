import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { adapters, inspect } from './adapters/index.mjs';
import { agora, credential, publish } from './agora.mjs';
import {
  check, checkText, Config, Fault, fault, hash, readJson, Request, seats, answers, reviews, slots, validated,
} from './contracts.mjs';
import { openJournal } from './journal.mjs';
import { freezeEvidence, makeMaps, phaseOf, promptFor, seatOf, templateVersion, validateBody } from './prompts.mjs';
import { latest, status } from './status.mjs';
import { temporary } from './process.mjs';

const unsafe = new Set(['SENSITIVE_CONTENT', 'TOOL_USE', 'UNSAFE_PROFILE', 'INTERNAL_LOG', 'CLEANUP_UNCERTAIN']);
const uncertain = new Set(['INTERRUPTED', 'CANCELLED', 'TIMEOUT', 'EPIPE', 'CLEANUP_UNCERTAIN',
  'BUDGET_EXHAUSTED', 'ABORTED', 'TRUNCATED_STREAM', 'PIPE_ERROR']);
function knownSecrets(config) {
  const values = Object.entries(process.env)
    .filter(([k, v]) => /(?:TOKEN|PASSWORD|API_KEY|SECRET)$/i.test(k) && v.length >= 6).map(([, v]) => v);
  for (const { tokenEnv } of Object.values(config.sites)) {
    if (tokenEnv && process.env[tokenEnv]) values.push(process.env[tokenEnv].trim());
  }
  return values;
}

async function configFor({ home, config }) {
  const path = join(home, 'config.json');
  return validated(Config, config ?? (existsSync(path) ? await readJson(path, 'INVALID_CONFIG') : { version: 1 }),
    'INVALID_CONFIG');
}

export async function doctor(options, probe = false) {
  const config = await configFor(options);
  const { home, tmp, signal } = options;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  await temporary(home, () => {});
  await temporary(tmp, () => {});
  const registry = options.registry ?? adapters(config, tmp);
  const agents = await inspect(registry, signal);
  if (probe) await Promise.all(seats.map(async s => {
    if (!agents[s].supported) return;
    try {
      const result = await registry[s].invoke({ signal, timeoutMs: Math.min(config.timeoutMs.answer, 60000),
        prompt: '只输出「圆桌就绪」，不要调用任何工具。', seat: s, slot: 'probe' });
      checkText(result.text, knownSecrets(config));
      check(result.text.trim() === '圆桌就绪', 'PROBE_MISMATCH');
      agents[s].probe = 'ok';
    } catch (e) {
      agents[s].probe = fault(e).code;
      agents[s].supported = false;
    }
  }));
  signal?.throwIfAborted();
  return { version: 1, ok: seats.every(s => agents[s].supported), home, agents, probe };
}

function session(journal, config, options) {
  const { run } = journal;
  const clock = performance.now();
  const previous = run.used_ms;
  const controller = new AbortController();
  const { signal } = controller;
  // A new explicit transport operation can finish a frozen result even when
  // deliberation has exhausted its budget. It can never start another model.
  const limit = run.result && previous >= config.timeoutMs.run ? previous + 90000 : config.timeoutMs.run;
  const elapsed = () => previous + Math.floor(performance.now() - clock);
  const remaining = () => Math.max(0, limit - elapsed());
  const save = () => {
    run.used_ms = elapsed();
    try { journal.save(); }
    catch (e) {
      const error = fault(e, 'STATE_ERROR');
      controller.abort(error);
      throw error;
    }
  };
  const guard = () => {
    if (journal.cancelled()) controller.abort(new Fault('CANCELLED'));
    if (!remaining()) controller.abort(new Fault('BUDGET_EXHAUSTED'));
    signal.throwIfAborted();
  };
  const cancel = () => {
    try { journal.cancel(); controller.abort(new Fault('CANCELLED')); }
    catch { controller.abort(new Fault('STATE_ERROR')); }
  };
  const phase = name => {
    guard();
    run.phase = name;
    save();
    options.progress?.({ run_id: run.request.run_id, phase: name, used_ms: run.used_ms, state: run.state });
  };
  const tick = setInterval(() => {
    if (signal.aborted) return;
    try {
      guard();
      if (elapsed() - run.used_ms >= 1000) save();
    } catch (e) { controller.abort(fault(e, 'STATE_ERROR')); }
  }, 100);
  const deadline = setTimeout(() => controller.abort(new Fault('BUDGET_EXHAUSTED')), Math.max(1, remaining()));
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  function close() {
    clearInterval(tick);
    clearTimeout(deadline);
    options.signal?.removeEventListener('abort', cancel);
  }
  return { run, save, guard, remaining, phase, signal, controller, close, config, secrets: knownSecrets(config) };
}

async function preflight(ctx, options) {
  const { run, signal, config, guard, secrets } = ctx;
  const { request } = run;
  if (run.result && request.publish === 'none') return;
  if (run.settings) check(run.settings.templateVersion === templateVersion, 'SETTINGS_CHANGED');
  const target = request.target;
  if (target) {
    const site = config.sites[target.site];
    check(Object.hasOwn(config.sites, target.site), 'UNKNOWN_SITE');
    check(!run.target || site.origin === run.target.origin, 'TARGET_MISMATCH');
    const token = credential(site, options.home);
    secrets.push(token);
    ctx.remote = agora({ target, site, token, signal, guard, remaining: ctx.remaining, fetchImpl: options.fetchImpl });
  }
  if (run.result) return;
  ctx.registry = options.registry ?? adapters(config, options.tmp);
  const reports = await inspect(ctx.registry, signal);
  guard();
  const failed = seats.filter(s => !reports[s].supported);
  if (failed.length) {
    run.errors = failed.map(seat => ({ seat, phase: 'preflight', code: reports[seat].reason || 'PREFLIGHT_FAILED' }));
    throw new Fault('PREFLIGHT_FAILED');
  }
  const chair = request.chair ?? config.chair;
  const settings = { templateVersion, chair, timeoutMs: config.timeoutMs,
    agents: Object.fromEntries(seats.map(s => [s, { version: reports[s].version,
      launcher: hash(reports[s].path ?? config.agents[s].launcher), model: config.agents[s].model,
      provider: config.agents[s].provider ?? null }])) };
  if (run.settings) {
    check(hash(settings) === hash(run.settings), 'SETTINGS_CHANGED');
    if (request.publish === 'all') {
      const { key, writable } = await ctx.remote.identity();
      check(hash(key) === hash(run.target), 'TARGET_MISMATCH');
      check(writable, 'READ_ONLY');
    }
    for (const text of [JSON.stringify(run.evidence), ...run.calls.map(c => c.body).filter(Boolean)]) {
      checkText(text, secrets);
    }
    return;
  }
  let sources = [], key;
  if (target) {
    const identity = await ctx.remote.identity();
    check(request.publish !== 'all' || identity.writable, 'READ_ONLY');
    key = identity.key;
    sources = await ctx.remote.exact(target.source_ids);
  }
  const evidence = freezeEvidence(request, sources, secrets);
  guard();
  Object.assign(run, { evidence, target: key, settings, chair });
  ctx.save();
}

async function callOnce(ctx, job) {
  const { slot, seat, prompt, input_hash } = job;
  const { run, signal, config, save, guard, registry, remaining, secrets, controller } = ctx;
  const call = { slot, seat, input_hash, status: 'started', attempt: (latest(run)[slot]?.attempt ?? 0) + 1,
    version: run.settings.agents[seat].version };
  const start = () => {
    guard();
    call.started_at = Date.now();
    run.calls.push(call);
    save();
  };
  try {
    guard();
    const output = await registry[seat].invoke({ slot, seat, prompt, signal, beforeSpawn: start,
      timeoutMs: Math.min(config.timeoutMs[phaseOf(slot)], remaining()) });
    guard();
    check(call.started_at, 'MISSING_START');
    call.body = validateBody(slot, output.text, secrets);
    call.model = /^[a-zA-Z0-9][\w./:+@-]{0,127}$/.test(output.actualModel ?? '') ? output.actualModel : 'unknown';
    if (call.model !== 'unknown') checkText(call.model, secrets);
    call.status = 'succeeded';
  } catch (e) {
    const err = fault(e, 'ADAPTER_FAILED');
    if (unsafe.has(err.code)) controller.abort(new Fault('ABORTED'));
    if (!call.started_at) throw err;
    delete call.body;
    delete call.model;
    call.status = uncertain.has(err.code) ? 'uncertain' : 'failed';
    if (err.code === 'SPAWN_FAILED') call.launched = false;
    call.code = err.code;
    if (err.detail.retry_after_ms != null) call.retry_after_ms = err.detail.retry_after_ms;
  }
  call.ended_at = Date.now();
  save();
}

async function deliberate(ctx, retry) {
  const { run, guard, save } = ctx;
  const bodies = {};
  for (const group of [answers, reviews, ['summary']]) {
    guard();
    if (group === reviews && !run.maps) {
      run.maps = makeMaps();
      save();
    }
    const jobs = [];
    const last = latest(run);
    for (const slot of group) {
      const seat = seatOf(slot, run.chair);
      const prompt = promptFor(slot, run.evidence, run.maps, bodies);
      const input_hash = hash({ slot, seat, prompt, settings: run.settings });
      const previous = last[slot];
      if (previous) {
        check(previous.input_hash === input_hash, 'INPUT_CHANGED');
        if (previous.status === 'succeeded') {
          bodies[slot] = previous.body;
          continue;
        }
        if (!retry.includes(slot)) continue;
      }
      jobs.push({ slot, seat, prompt, input_hash });
    }
    if (jobs.length) {
      ctx.phase(phaseOf(group[0]));
      const results = await Promise.allSettled(jobs.map(job => callOnce(ctx, job)));
      const rejected = results.find(r => r.status === 'rejected');
      if (rejected) throw rejected.reason;
    }
    guard();
    const done = latest(run);
    for (const slot of group) {
      check(done[slot]?.status === 'succeeded', 'INCOMPLETE');
      bodies[slot] = done[slot].body;
    }
  }
  guard();
  run.result = bodies;
  save();
}

export async function execute({ command, request, id, retry = [], details = false }, options) {
  let initialConfig;
  if (command === 'run') {
    request = validated(Request, request);
    id = request.run_id;
    // A pasted site credential must not end up even in the initial snapshot.
    if (!existsSync(join(options.home, 'runs', id, 'state.sqlite'))) {
      initialConfig = await configFor(options);
      const secrets = knownSecrets(initialConfig);
      const site = request.target && initialConfig.sites[request.target.site];
      if (site?.tokenFile) secrets.push(credential(site, options.home));
      for (const s of [request.question, request.brief]) if (s.trim()) checkText(s, secrets);
    }
  }
  const journal = openJournal(options.home, id, command, request);
  const { run } = journal;
  let ctx;
  try {
    if (command === 'status' || command === 'cancel' || (command === 'run' && !journal.created))
      return status(journal, details);
    if (command === 'publish') {
      check(run.request.publish === 'all' && run.result, 'NOT_AUTHORISED');
      check(!journal.cancelled() && run.state !== 'cancelled', 'RESUME_REQUIRED');
    }
    const last = latest(run);
    check(new Set(retry).size === retry.length && retry.every(slot =>
      command === 'resume' && slots.includes(slot) && ['failed', 'uncertain'].includes(last[slot]?.status)),
      'INVALID_RETRY');
    if (run.state === 'completed' && command !== 'publish') return status(journal);
    journal.resume();
    run.errors = [];
    run.state = 'running';
    try {
      const config = initialConfig ?? await configFor(options);
      ctx = session(journal, config, options);
      ctx.guard();
      ctx.save();
      await preflight(ctx, options);
      if (!run.result) await deliberate(ctx, retry);
      ctx.guard();
      if (run.request.publish === 'all') await publish(ctx);
      ctx.guard();
      run.state = 'completed';
      run.phase = 'done';
      ctx.save();
    } catch (e) {
      const err = fault(ctx?.signal.reason ?? e, 'STATE_ERROR');
      const cancelled = journal.cancelled() || err.code === 'CANCELLED';
      run.state = cancelled ? 'cancelled' : 'paused';
      if (run.result && run.request.publish === 'all' && run.publication !== 'verifying') {
        run.publication = Object.values(run.outbox).some(item => item.id) ? 'partial' : 'blocked';
      }
      if (!run.errors.length && !['INCOMPLETE', 'ABORTED'].includes(err.code)) {
        run.errors.push({ phase: run.phase, code: cancelled ? 'CANCELLED' : err.code, ...err.detail });
      }
      if (ctx) ctx.save();
      else journal.save();
    }
    return status(journal, details);
  } finally {
    ctx?.close();
    journal.close();
  }
}

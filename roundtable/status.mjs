import { answers, reviews, order, Result, validated } from './contracts.mjs';
import { phaseOf } from './prompts.mjs';

export function latest(run) {
  return Object.fromEntries(run.calls.map(c => [c.slot, c]));
}

export function status(journal, details = false) {
  const { run, directory } = journal;
  const last = latest(run);
  const calls = Object.values(last);
  const success = calls.filter(c => c.status === 'succeeded');
  const count = group => success.filter(c => group.includes(c.slot)).length;
  const errors = [...run.errors];
  const retry = [];
  for (const c of calls) {
    if (c.status === 'failed' || c.status === 'uncertain') {
      errors.push({ phase: phaseOf(c.slot), seat: c.seat, slot: c.slot, code: c.code,
        uncertain: c.status === 'uncertain', retry_after_ms: c.retry_after_ms });
      retry.push('--retry ' + c.slot);
    }
  }
  const warnings = [];
  const models = Object.fromEntries(success.map(c => [c.slot, c.model]));
  if (success.some(c => c.model === 'unknown')) warnings.push('MODEL_UNKNOWN');
  const names = answers.map(s => models[s]).filter(n => n && n !== 'unknown');
  if (new Set(names).size < names.length) warnings.push('SHARED_MODEL');
  if (retry.length) warnings.push('RETRY_MAY_COST');
  const cancel_requested = journal.cancelled();
  const state = cancel_requested && run.state === 'paused' ? 'cancelled' : run.state;
  const message_ids = {};
  const unconfirmed = [];
  for (const slot of order) {
    const item = run.outbox[slot];
    if (item?.id) message_ids[slot] = item.id;
    else if (item?.attempted) unconfirmed.push(slot);
  }
  const id = run.request.run_id;
  let next = null;
  if (state === 'running') next = 'status ' + id;
  else if (state === 'paused' || state === 'cancelled') {
    next = run.result && run.request.publish === 'all' && !cancel_requested
      ? 'publish ' + id : ['resume', id, ...retry].join(' ');
    if (errors.some(e => ['CLEANUP_UNCERTAIN', 'BUDGET_EXHAUSTED'].includes(e.code)) && !run.result) next = null;
  }
  return validated(Result, {
    version: 1, run_id: id, directory, state, phase: run.phase, chair: run.chair, cancel_requested,
    counts: { answers: count(answers), reviews: count(reviews), calls_started: run.calls.filter(c => c.launched !== false).length },
    used_ms: run.used_ms, summary: run.result?.summary ?? null, models, warnings,
    ...(details ? { responses: Object.fromEntries(success.map(c => [c.slot, c.body])), maps: run.maps } : {}),
    publication: { state: run.publication, message_ids, unconfirmed,
      unsent: run.request.publish === 'none' ? 0 : order.length - Object.keys(message_ids).length - unconfirmed.length },
    errors, next: next && 'node roundtable/cli.mjs ' + next,
  }, 'CORRUPT_STATE');
}

export function exitCode(data) {
  if (data.state === 'completed') return 0;
  if (data.state === 'cancelled' || data.cancel_requested) return 130;
  if (data.state === 'running') return 5;
  if (data.summary !== null) return 4;
  if (data.phase === 'preflight' || data.state === 'failed') return 2;
  return 3;
}

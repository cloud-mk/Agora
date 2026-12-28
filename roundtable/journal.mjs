import { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { check, Fault, hash, Request, validated, uuid } from './contracts.mjs';

// One small, atomic snapshot per meeting. An independent SQLite transaction
// owns execution; the snapshot DB is never locked across an external call.
export function openJournal(home, runId, command, request) {
  const id = validated(uuid, runId);
  const directory = join(home, 'runs', id);
  const path = join(directory, 'state.sqlite');
  const reader = command === 'status' || command === 'cancel';
  const fresh = command === 'run';
  if (fresh) mkdirSync(directory, { recursive: true, mode: 0o700 });
  check(fresh || existsSync(path), 'RUN_NOT_FOUND');
  for (const file of [join(home, 'runs'), directory, path, join(directory, 'owner.sqlite')]) {
    check(!existsSync(file) || !lstatSync(file).isSymbolicLink(), 'UNSAFE_DIRECTORY');
  }
  let db, owner;
  const close = () => { try { db?.close(); } finally { owner?.close(); } };
  try {
    owner = new DatabaseSync(join(directory, 'owner.sqlite'));
    const acquire = () => {
      try { owner.exec('BEGIN IMMEDIATE'); return true; }
      catch (e) { if (e.errcode === 5) return false; throw e; }
    };
    if (!reader) check(acquire(), 'RUN_BUSY');
    db = new DatabaseSync(path);
    db.exec('PRAGMA busy_timeout=2000');
    if (fresh) db.exec('CREATE TABLE IF NOT EXISTS snapshot(id INTEGER PRIMARY KEY CHECK(id=1),' +
      ' json TEXT NOT NULL, digest TEXT NOT NULL, cancel INTEGER NOT NULL DEFAULT 0)');
    const row = db.prepare('SELECT * FROM snapshot WHERE id=1').get();
    const created = !row;
    let run;
    if (!row) {
      check(fresh, 'RUN_NOT_FOUND');
      run = { version: 1, request, request_hash: hash(request), phase: 'preflight', state: 'running',
        chair: request.chair ?? null, publication: request.publish === 'all' ? 'pending' : 'not_requested',
        calls: [], outbox: {}, errors: [], used_ms: 0, created_at: Date.now() };
      const json = JSON.stringify(run);
      db.prepare('INSERT INTO snapshot(id,json,digest) VALUES(1,?,?)').run(json, hash(json));
    } else {
      check(hash(row.json) === row.digest, 'CORRUPT_STATE');
      run = JSON.parse(row.json);
      check(run.version === 1 && run.request.run_id === id &&
        hash(validated(Request, run.request, 'CORRUPT_STATE')) === run.request_hash, 'CORRUPT_STATE');
      if (fresh) check(run.request_hash === hash(request), 'RUN_CONFLICT');
    }
    const cancelled = () => !!db.prepare('SELECT cancel FROM snapshot WHERE id=1').get().cancel;
    function cancel() {
      db.prepare("UPDATE snapshot SET cancel=1 WHERE id=1 AND json_extract(json,'$.state') NOT IN ('completed','failed')").run();
    }
    function save() {
      check(!reader, 'NO_OWNER');
      run.updated_at = Date.now();
      const json = JSON.stringify(run);
      const result = db.prepare('UPDATE snapshot SET json=?, digest=? WHERE id=1 AND (cancel=0 OR ?=1)')
        .run(json, hash(json), Number(run.state === 'cancelled'));
      check(result.changes === 1, 'CANCELLED');
    }
    if (command === 'cancel') cancel();
    // A crashed owner cannot report its last billable call. Display the same
    // conservative status on read, but persist it only under the writer lock.
    if (!created && run.state === 'running' && (!reader || acquire())) {
      for (const c of run.calls) if (c.status === 'started') {
        c.status = 'uncertain';
        c.code = 'INTERRUPTED';
      }
      run.state = cancelled() ? 'cancelled' : 'paused';
      run.errors = [{ phase: run.phase, code: 'INTERRUPTED' }];
      if (!reader) save();
    }
    // Only clear a pre-existing cancellation after validating the retry list.
    // A new request to cancel during startup must not be overwritten.
    function resume() {
      if (command === 'resume' && row?.cancel) db.prepare('UPDATE snapshot SET cancel=0 WHERE id=1').run();
    }
    return { run, directory, created, save, cancel, cancelled, resume, close };
  } catch (e) {
    close();
    if (e instanceof Fault) throw e;
    throw new Fault('STATE_ERROR');
  }
}

import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { execute } from '../../../roundtable/runner.mjs';
import { seats } from '../../../roundtable/contracts.mjs';
import { capture, temporary } from '../../../roundtable/process.mjs';
import * as codex from '../../../roundtable/adapters/codex.mjs';
import * as hermes from '../../../roundtable/adapters/hermes.mjs';
import * as agy from '../../../roundtable/adapters/agy.mjs';

const drivers = { codex, hermes, agy };
export const fixture = file => fileURLToPath(new URL(file, import.meta.url));
export const cli = fixture('../../../roundtable/cli.mjs');
export const question = '中文🌱\n"引号" \' & | % $(echo private) ' + String.fromCharCode(96);
export const request = () => ({ version: 1, run_id: randomUUID(), question });
export const answer = slot => slot === 'summary' ? '保留异议 [R2]，验证 [A1]' :
  slot.startsWith('a:') ? '观点' + slot : '## A\n依据\n## B\n测试';
export const fail = code => e => e.code === code;

export function mockRegistry(fn = job => ({ text: answer(job.slot) })) {
  return Object.fromEntries(seats.map(seat => [seat, {
    inspect: async () => ({ version: '1.0.0', supported: true }),
    async invoke(job) { job.beforeSpawn?.(); return fn(job); },
  }]));
}

export function children(root, modes = {}, events = []) {
  const registry = mockRegistry();
  for (const s of seats) {
    registry[s].invoke = job => temporary(root, async cwd => {
      const { slot, prompt, seat } = job;
      events.push({ slot, seat, prompt, state: 'start', cwd });
      const spec = drivers[s].build({ cwd, prompt }, { model: s === 'hermes' ? 'test-model' : null, provider: 'mock' });
      const args = [fixture('fake.mjs'), slot, seat, modes[slot] ?? 'normal', root];
      const result = await capture({ ...spec, exe: process.execPath, args }, { cwd, ...job });
      events.push({ slot, state: 'done' });
      return result;
    });
  }
  return registry;
}

export function local(t) {
  const root = mkdtempSync(join(process.env.AGORA_RT_TMP || tmpdir(), 'rt-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const options = { home: join(root, 'home'), tmp: root, registry: mockRegistry(), config: { version: 1 } };
  const req = request();
  const run = () => execute({ command: 'run', request: req }, options);
  const action = (command, ...retry) => execute({ command, id: req.run_id, retry, details: true }, options);
  return { root, req, options, run, action };
}

export async function until(condition) {
  for (let i = 0; i < 300; i++) {
    if (await condition()) return;
    await sleep(25);
  }
  throw new Error('fixture timed out');
}

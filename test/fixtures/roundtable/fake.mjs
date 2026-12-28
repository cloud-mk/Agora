// This standalone fixture never contacts a provider. The real protocol readers
// consume its output and the test supplies the executable only via its registry.
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Default node --test discovery also loads fixture files without arguments.
if (import.meta.main && process.argv.length === 6) await fakeClient();

async function fakeClient() {
  const [slot, seat, mode, root] = process.argv.slice(2);
  const line = o => console.log(JSON.stringify(o));
  if (seat === 'agy') line({ event: 'init', init: { agent: 'agora-reader',
    permission_mode: 'request-review', tools: mode === 'unsafe' ? ['run_command'] : [] } });
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  const prompt = seat === 'agy' ? JSON.parse(raw).message.content : raw;
  if (process.env.AGORA_RT_CHILD !== '1' || process.env.NODE_OPTIONS || process.env.GITHUB_TOKEN ||
    process.env.FIXTURE_AUTH || process.env.AGORA_RT_HOME) process.exit(12);
  if (seat === 'hermes' && process.env.PYTHONUTF8 !== '1') process.exit(13);
  if (mode === 'tree') {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { windowsHide: true });
    writeFileSync(join(root, 'tree'), String(child.pid));
    setInterval(() => process.stderr.write('wait\n'), 30);
    await sleep(30000);
  }
  if (mode === 'hold') await sleep(1300);
  if (mode === 'barrier') {
    writeFileSync(join(root, seat), 'ready');
    for (let i = 0; i < 500 && !['codex', 'hermes', 'agy'].every(s => existsSync(join(root, s))); i++)
      await sleep(10);
    if (!['codex', 'hermes', 'agy'].every(s => existsSync(join(root, s)))) process.exit(14);
    await sleep(({ codex: 145, hermes: 65, agy: 1 })[seat] + Math.random() * 20);
  }
  if (mode === 'stderr') for (let i = 0; i < 64; i++) process.stderr.write('trace'.repeat(1024));
  if (mode === 'huge') process.stdout.write('x'.repeat(1048577));
  if (mode === 'invalid') process.stdout.write(Buffer.from([255, 10]));
  if (mode === 'quota') {
    process.stderr.write('quota exhausted, retry-after: 60');
    process.exitCode = 2;
  }
  if (mode === 'tool') line({ type: 'tool_use', name: 'unexpected' });
  if (mode === 'malformed') line({ type: 'result', exit_code: 0 });
  if (mode === 'missing') process.exit(0);
  const text = mode === 'short' ? '## A\n只有一节' : mode === 'echo' ? prompt :
    slot === 'summary' ? '结论 [A1]。保留少数意见 [R2]，用窄屏验证。' :
    slot.startsWith('r:') ? '## A\r\n可行 🌱\r\n## B\r\n' + (seat === 'hermes' ? '反对，请验证' : '同意') :
      '第' + ({ codex: '甲', hermes: '乙', agy: '丙' })[seat] + '份依据 🌱';
  let terminal;
  if (seat === 'codex') {
    writeFileSync('answer.txt', text);
    terminal = { type: 'turn.completed' };
  } else if (seat === 'hermes') {
    process.stdout.write('\ufeff' + JSON.stringify({ type: 'system', subtype: 'init', model: 'test-model' }) + '\r\n');
    terminal = { type: 'result', exit_code: 0, text };
  } else terminal = { event: 'result', result: { status: 'SUCCESS', response: text } };
  if (mode === 'double') line(terminal);
  if (mode === 'nonzero') process.exitCode = 9;
  const bytes = Buffer.from(JSON.stringify(terminal));
  const cut = Math.max(1, bytes.indexOf('🌱') + 2);
  process.stdout.write(bytes.subarray(0, cut));
  await sleep(5);
  process.stdout.write(bytes.subarray(cut));
}

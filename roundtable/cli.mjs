import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { check, Fault, fault, readJson, validated, uuid, slots } from './contracts.mjs';
import { doctor, execute } from './runner.mjs';
import { exitCode } from './status.mjs';

async function parse([command, ...args]) {
  if (command === 'doctor') {
    check(!args.length || (args.length === 1 && args[0] === '--probe'), 'INVALID_ARGUMENTS');
    return { command, probe: !!args.length };
  }
  if (command === 'run') {
    check(args.length === 2 && args[0] === '--input', 'INVALID_ARGUMENTS');
    return { command, request: await readJson(args[1], 'INVALID_INPUT') };
  }
  check(['status', 'cancel', 'resume', 'publish'].includes(command), 'INVALID_ARGUMENTS');
  const id = validated(uuid, args.shift());
  if (command === 'status' && args.length === 1 && args[0] === '--details') return { command, id, details: true };
  const retry = [];
  while (args.length) {
    check(command === 'resume' && args.shift() === '--retry' && slots.includes(args[0]), 'INVALID_ARGUMENTS');
    retry.push(args.shift());
  }
  return { command, id, retry };
}

const controller = new AbortController();
const cancel = () => controller.abort(new Fault('CANCELLED'));
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);
// A disconnected caller can retrieve the same run through status.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
try {
  check(!process.env.AGORA_RT_CHILD, 'RECURSION');
  const input = await parse(process.argv.slice(2));
  const options = {
    home: resolve(process.env.AGORA_RT_HOME || join(process.env.LOCALAPPDATA || homedir(), 'AgoraRoundtable')),
    tmp: process.env.AGORA_RT_TMP, signal: controller.signal,
    progress: data => process.stderr.write(JSON.stringify(data) + '\n'),
  };
  const data = input.command === 'doctor' ? await doctor(options, input.probe) : await execute(input, options);
  process.stdout.write(JSON.stringify(data) + '\n');
  process.exitCode = input.command === 'doctor' ? (data.ok ? 0 : 2) : exitCode(data);
} catch (e) {
  const { code } = fault(e);
  process.stdout.write(JSON.stringify({ version: 1, error: code }) + '\n');
  process.exitCode = code === 'CANCELLED' ? 130 : ['RUN_BUSY', 'RUN_CONFLICT'].includes(code) ? 5 : 2;
}

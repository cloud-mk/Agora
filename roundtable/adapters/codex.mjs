import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { check } from '../contracts.mjs';
import { classifyError } from '../process.mjs';

// shell_tool gates registration of both shell backends. unified_exec only
// selects the implementation and can remain true on Windows.
const features = ['shell_tool', 'hooks', 'apps', 'plugins', 'view_image', 'config_tools',
  'browser_use', 'computer_use', 'multi_agent', 'multi_agent_v2'];
const args = ['--ask-for-approval', 'never', 'exec', '--ephemeral', '--ignore-user-config',
  '--sandbox', 'read-only', '--skip-git-repo-check', '--no-read-memories', '--no-subagents',
  '--web-search', 'disabled', '--json', ...features.flatMap(f => ['--disable', f])];

export async function inspect(run) {
  const help = await run(['exec', '--help']);
  const options = await run(['--help']);
  const listed = await run([...features.flatMap(f => ['--disable', f]), 'features', 'list']);
  check(options.includes('--ask-for-approval') &&
    ['--ephemeral', '--ignore-user-config', 'read-only', '--skip-git-repo-check', '--no-read-memories',
      '--no-subagents', '--web-search', '--output-last-message', '--json', '--model', 'stdin']
      .every(flag => help.includes(flag)) &&
    features.every(name => new RegExp('^' + name + '\\s+.*\\bfalse\\s*$', 'm').test(listed)), 'UNSAFE_PROFILE');
}

export function build({ cwd, prompt }, config) {
  const path = join(cwd, 'answer.txt');
  let completed = false;
  return {
    args: [...args, '-o', path, ...(config.model ? ['--model', config.model] : []), '-'],
    input: prompt,
    protocol: {
      event(e) {
        check(!completed && typeof e.type === 'string', 'PROTOCOL_ERROR');
        if (e.type === 'turn.failed' || e.type === 'error') throw classifyError(e.error?.message ?? e.message);
        if (e.type === 'turn.completed') completed = true;
        else if (e.type.startsWith('item.')) {
          check(['agent_message', 'reasoning'].includes(e.item?.type), 'TOOL_USE');
        } else check(['thread.started', 'turn.started'].includes(e.type), 'PROTOCOL_ERROR');
      },
      final() {
        check(completed, 'MISSING_RESULT');
        const st = lstatSync(path, { throwIfNoEntry: false });
        check(st?.isFile() && st.nlink === 1, 'MISSING_RESULT');
        check(st.size <= 16384, 'OUTPUT_LIMIT');
        return { text: new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)) };
      },
    },
  };
}

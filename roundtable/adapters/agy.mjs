import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check } from '../contracts.mjs';
import { classifyError } from '../process.mjs';

function reader(cwd) {
  const dir = join(cwd, '.agents', 'agents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'agora-reader.md'), [
    '---', 'name: agora-reader', 'description: Evaluate supplied text only.',
    'mainAgent: true', 'subagent: false', 'excludeDefaultComponents: true', 'tools: []', 'mcpServers: []',
    '---', '仅根据给定材料作答。不得访问工作区、调用工具或联系其他参与者。',
  ].join('\n'), { flag: 'wx' });
  const path = join(cwd, 'settings.json');
  writeFileSync(path, JSON.stringify({ permissions: { deny: ['command(*)', 'write_file(*)', 'read_file(*)',
    'mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)'] } }), { flag: 'wx' });
  return path;
}

export async function inspect(run, config, cwd) {
  const help = await run(['--help']);
  check(['--agent', '--settings', '--disable-slash-commands', '--input-format', '--output-format',
    '--model', 'stream-json', 'agents'].every(flag => help.includes(flag)), 'UNSAFE_PROFILE');
  const settings = reader(cwd);
  check((await run(['agents', '--settings', settings])).includes('agora-reader'), 'UNSAFE_PROFILE');
}

export function build({ prompt, cwd }, config) {
  let init, result;
  return {
    args: ['--agent', 'agora-reader', '--settings', reader(cwd), '--disable-slash-commands',
      '--input-format', 'stream-json', '--output-format', 'stream-json',
      ...(config.model ? ['--model', config.model] : [])],
    input: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n',
    waitForInit: true,
    protocol: {
      event(e) {
        check(!result, 'PROTOCOL_ERROR');
        if (!init) {
          init = e.init;
          check(e.event === 'init' && init?.agent === 'agora-reader' &&
            init.permission_mode === 'request-review' && Array.isArray(init.tools) &&
            init.tools.length === 0, 'UNSAFE_PROFILE');
          check(!config.model || init.model === config.model, 'MODEL_MISMATCH');
          return 'ready';
        }
        if (e.event === 'result') {
          if (e.result?.status !== 'SUCCESS' || e.result.error)
            throw classifyError(e.result?.error || e.result?.response, 'AGY_FAILED');
          check(typeof e.result.response === 'string', 'INVALID_TEXT');
          result = { text: e.result.response, actualModel: init.model };
        } else {
          check(e.event === 'step_update', 'PROTOCOL_ERROR');
          const step = e.step_update;
          check(['user_input', 'agent_response', 'thinking', 'checkpoint'].includes(step?.step_type) &&
            !step.tool_name && !step.tool_info && !step.subagent_info, 'TOOL_USE');
        }
      },
      final() {
        check(result, 'MISSING_RESULT');
        return result;
      },
    },
  };
}

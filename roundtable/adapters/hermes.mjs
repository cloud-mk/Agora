import { check } from '../contracts.mjs';
import { classifyError } from '../process.mjs';

export async function inspect(run, config) {
  const help = await run(['chat', '--help']);
  check(['--query-file', 'stdin', '--oneshot', 'stream-json', '--safe-mode', '--toolsets',
    '--provider', '--model', '--ignore-rules'].every(flag => help.includes(flag)), 'UNSAFE_PROFILE');
  check(config.model && config.provider && !['auto', 'custom'].includes(config.provider.toLowerCase()),
    'HERMES_MODEL_PROVIDER_REQUIRED');
}

export function build({ prompt }, config) {
  let result, model;
  return {
    args: ['chat', '--oneshot', '--query-file', '-', '--format', 'stream-json', '--safe-mode',
      '--ignore-rules', '--model', config.model, '--provider', config.provider, '-t', 'todo'],
    input: prompt,
    protocol: {
      event(e) {
        check(!result, 'PROTOCOL_ERROR');
        if (e.type === 'system' && e.subtype === 'init') {
          check(!model, 'PROTOCOL_ERROR');
          model = e.model;
          check(!model || model === config.model, 'MODEL_MISMATCH');
        } else if (e.type === 'result') {
          if (e.exit_code !== 0 || e.error) throw classifyError(e.error || e.text, 'HERMES_FAILED');
          check(typeof e.text === 'string', 'INVALID_TEXT');
          result = { text: e.text, actualModel: model };
        } else {
          check(e.type !== 'tool_use' && e.type !== 'tool_result', 'TOOL_USE');
          check(e.type === 'text', 'PROTOCOL_ERROR');
        }
      },
      final() {
        check(result, 'MISSING_RESULT');
        return result;
      },
    },
  };
}

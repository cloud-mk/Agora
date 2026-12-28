import { join } from 'node:path';
import { execute } from '../../../roundtable/runner.mjs';
import { children, question } from './support.mjs';

// Default node --test discovery also loads fixture files without arguments.
if (import.meta.main && process.argv.length === 4) await testHost();

async function testHost() {
  const [root, run_id] = process.argv.slice(2);
  const options = { home: join(root, 'home'), tmp: root, registry: children(root, { 'a:hermes': 'hold' }) };
  console.log(JSON.stringify(await execute({ command: 'run', request: { version: 1, run_id, question } }, options)));
}

// Parent kills this process either side of saving the fifth POST receipt.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { execute } from '../../../roundtable/runner.mjs';
import { mockRegistry, question } from './support.mjs';

// Default node --test discovery also loads fixture files without arguments.
if (import.meta.main && process.argv.length === 6) await testPublisher();

async function testPublisher() {
  const [root, id, origin, mode] = process.argv.slice(2);
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('loopback only');
  const request = { version: 1, run_id: id, question,
    target: { site: 'fake', project_id: 'demo', topic_id: 'decision' }, publish: 'all' };
  let posted = false;
  async function fetchImpl(url, options) {
    if (mode === 'saved' && posted) return stopHere();
    const response = await fetch(url, options);
    if (options.method === 'POST' && JSON.parse(options.body).client_hint.endsWith(':r:codex')) {
      posted = true;
      if (mode === 'lost') {
        await response.arrayBuffer();
        return stopHere();
      }
    }
    return response;
  }
  async function stopHere() {
    writeFileSync(join(root, mode), 'waiting');
    await sleep(30000);
    throw new Error('expected owner termination');
  }
  const config = { version: 1, sites: { fake: { origin, tokenEnv: 'FIXTURE_AUTH' } } };
  const command = mode === 'lost' ? 'run' : 'publish';
  await execute({ command, id, request }, { home: join(root, 'home'), config, registry: mockRegistry(), fetchImpl });
}

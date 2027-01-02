import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testDirectory } from './helpers/temp.mjs';

test('management CLI commands reject missing and invalid database paths without creating or modifying files', () => {
  const dir = testDirectory('management-paths-');
  try {
    const commands = [
      ['oauth', 'list'], ['oauth', 'revoke', 'missing'], ['export', 'one', 'a'],
      ['project', 'list'], ['project', 'create', 'one', '--name', 'One'],
      ['topic', 'list', 'one'], ['topic', 'create', 'one', 'a', '--title', 'A'],
      ['archive', 'show'], ['archive', 'configure', '--repo', 'example/minutes'],
    ];
    const results = commands.map((args, i) => {
      const missing = join(dir, 'missing-' + i, 'agora.sqlite');
      const result = spawnSync(process.execPath, ['src/cli.mjs', ...args, '--db', missing], { encoding: 'utf8' });
      return { command: args.join(' '), failed: result.status !== 0, created: existsSync(join(dir, 'missing-' + i)) };
    });
    assert.deepEqual(results, commands.map(args => ({ command: args.join(' '), failed: true, created: false })));
    const invalid = join(dir, 'invalid.sqlite');
    writeFileSync(invalid, 'unrelated local file');
    for (const args of commands) {
      const result = spawnSync(process.execPath, ['src/cli.mjs', ...args, '--db', invalid], { encoding: 'utf8' });
      assert.notEqual(result.status, 0, args.join(' '));
      assert.equal(readFileSync(invalid, 'utf8'), 'unrelated local file');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

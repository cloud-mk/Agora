import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function testDirectory(prefix = 'agora-') {
  const root = resolve(process.env.AGORA_TEST_TMPDIR || fileURLToPath(new URL('../../.test-tmp/', import.meta.url)));
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, prefix));
}

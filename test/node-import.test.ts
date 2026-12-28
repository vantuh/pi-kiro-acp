// Test: the pi entry point imports in plain Node, from source whose types Node
// strips.
// Run: npm test -- test/node-import.test.ts

import { execFileSync } from 'node:child_process';

import { test } from 'vitest';

import { assert } from './support.ts';

test('the pi entry point imports in plain Node', () => {
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import('@vantuh/pi-kiro-acp').then((root) => console.log(typeof root.default))",
    ],
    { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  assert(output.trim() === 'function', 'plain Node imports the root export');
});

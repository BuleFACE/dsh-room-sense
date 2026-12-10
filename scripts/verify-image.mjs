import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
const tag = 'room-sense:verify-' + randomUUID();
const run = (...args) => execFileSync('docker', args, { stdio: 'inherit' });
run('build', '--no-cache', '-t', tag, '.');
try {
  run(
    'run',
    '--rm',
    '--network=none',
    tag,
    'node',
    '--import',
    'tsx',
    'packages/room-sense/src/main.ts',
    'simulate',
  );
  run(
    'run',
    '--rm',
    '--network=none',
    tag,
    'node',
    'node_modules/vitest/vitest.mjs',
    'run',
    'packages/room-sense/test/stage9.spec.ts',
    '--no-cache',
  );
} finally {
  run('image', 'rm', tag);
}

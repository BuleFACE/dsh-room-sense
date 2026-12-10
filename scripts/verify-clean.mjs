import { mkdtempSync, cpSync, rmSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { execFileSync } from 'node:child_process';
const dir = mkdtempSync(join(tmpdir(), 'roomsense-clean-'));
try {
  for (const path of [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'tsconfig.base.json',
    'tsconfig.build.json',
    'packages',
    'test',
    'scripts',
    'deploy/compose.yaml',
    'deploy/client.compose.yaml',
    'deploy/kubernetes.yaml',
    'deploy/registration.example.yaml',
    'Dockerfile',
  ]) {
    cpSync(path, join(dir, path), {
      recursive: true,
      filter: (p) =>
        !lstatSync(p).isSymbolicLink() &&
        !/^(node_modules|dist|coverage|\.env.*)$|\.(local\..*|pem|key|log)$/.test(basename(p)),
    });
  }
  const npm = (...args) =>
    execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
      cwd: dir,
      stdio: 'inherit',
      env: { ...process.env, NODE_PATH: '', INIT_CWD: dir },
    });
  npm('ci', '--include=dev', '--no-audit', '--no-fund');
  npm('run', 'typecheck');
  npm('run', 'build');
  npm('start', '--', 'simulate');
  npm('test');
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

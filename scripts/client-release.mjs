import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trim();
const platform = 'linux/arm64';
const deps = ['postgres:17-bookworm', 'nats:2.12-alpine'];
const digest = async (path) => {
  const h = createHash('sha256');
  for await (const c of createReadStream(path)) h.update(c);
  return h.digest('hex');
};
const names = ['images.tar', 'client.compose.yaml', 'client-release.mjs'];
export async function verify(dir) {
  const meta = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  if (meta.platform !== platform || !/^room-sense:[a-z0-9][a-z0-9._-]{0,80}$/.test(meta.image))
    throw Error('invalid target');
  for (const name of names)
    if (meta.hashes[name] !== (await digest(join(dir, name)))) throw Error('invalid archive ' + name);
  return meta;
}
export const scopes = {
  text: ['A-01', 'A-15', 'A-23', 'A-25', 'A-34', 'A-49', 'A-50'],
  media: ['A-38', 'A-41', 'A-43', 'A-44'],
  encryption: ['A-17', 'A-18', 'A-19', 'A-22', 'A-22b', 'A-42'],
  platform: ['A-35', 'A-36', 'A-46'],
  arm64: ['build', 'offline-start', 'restart', 'rollback'],
};
export function record(scope, build) {
  if (!Object.hasOwn(scopes, scope) || !/^sha256:[0-9a-f]{64}$/.test(build))
    throw Error('invalid evidence scope');
  return {
    matrix_mode: 'client',
    scope,
    build,
    created: new Date().toISOString(),
    accountHash: null,
    deviceHash: null,
    generation: null,
    reviewerHash: null,
    checks: scopes[scope].map((id) => ({ id, status: 'pending', receiptSha256: null })),
  };
}
export async function checkEvidence(dir) {
  const v = JSON.parse(await readFile(join(dir, 'evidence.json'), 'utf8')),
    base = record(v.scope, v.build);
  if (
    v.matrix_mode !== 'client' ||
    !Number.isSafeInteger(v.generation) ||
    v.generation < 1 ||
    ![v.accountHash, v.deviceHash, v.reviewerHash].every(
      (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x),
    ) ||
    v.checks.length !== base.checks.length
  )
    throw Error('incomplete evidence');
  for (const [i, c] of base.checks.entries()) {
    const actual = v.checks[i];
    if (
      actual.id !== c.id ||
      actual.status !== 'passed' ||
      actual.receiptSha256 !== (await digest(join(dir, c.id + '.receipt')))
    )
      throw Error('missing or changed evidence ' + c.id);
  }
  return v.scope;
}
async function run([action, folder, value, build]) {
  if (!folder) throw Error('output directory required');
  const dir = resolve(folder);
  if (action === 'record') {
    const rec = record(value, build);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'evidence.json'), JSON.stringify(rec, null, 2), { flag: 'wx' });
    return;
  }
  if (action === 'check') {
    console.log('Evidence integrity only', await checkEvidence(dir));
    return;
  }
  if (action === 'pack') {
    if (!/^[a-z0-9][a-z0-9._-]{0,80}$/.test(value ?? '')) throw Error('release ID required');
    const image = 'room-sense:' + value;
    await mkdir(dir);
    docker('buildx', 'build', '--load', '--platform', platform, '-t', image, '.');
    for (const dep of deps) docker('pull', '--platform', platform, dep);
    const ids = {};
    for (const name of [image, ...deps]) {
      if (docker('image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', name) !== platform)
        throw Error('architecture mismatch');
      ids[name] = docker('image', 'inspect', '--format', '{{.Id}}', name);
    }
    docker(
      'run',
      '--rm',
      '--network=none',
      '--platform',
      platform,
      image,
      'node',
      '--import',
      'tsx',
      'packages/room-sense/src/main.ts',
      'simulate',
    );
    docker(
      'run',
      '--rm',
      '--network=none',
      '--platform',
      platform,
      image,
      'node',
      'node_modules/vitest/vitest.mjs',
      'run',
      'packages/room-sense/test/stage12-crypto.spec.ts',
      '--no-cache',
    );
    docker('save', '-o', join(dir, 'images.tar'), image, ...deps);
    await copyFile('deploy/client.compose.yaml', join(dir, names[1]));
    await copyFile(new URL(import.meta.url), join(dir, names[2]));
    const hashes = {};
    for (const name of names) hashes[name] = await digest(join(dir, name));
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ platform, image, ids, hashes }, null, 2));
    console.log('Manifest SHA256', await digest(join(dir, 'manifest.json')));
    return;
  }
  if (!['verify', 'load', 'start', 'rollback', 'probe', 'restart'].includes(action))
    throw Error('invalid command');
  const meta = await verify(dir);
  if (action === 'verify') {
    console.log(meta.image, meta.platform);
    return;
  }
  if (action === 'load') docker('load', '-i', join(dir, 'images.tar'));
  for (const name of [meta.image, ...deps])
    if (docker('image', 'inspect', '--format', '{{.Id}}', name) !== meta.ids[name])
      throw Error('image mismatch');
  if (action === 'load') return;
  process.env.RS_IMAGE = meta.image;
  const compose = (...args) => docker('compose', '-f', join(dir, 'client.compose.yaml'), ...args);
  if (action === 'start') compose('up', '-d', '--pull', 'never');
  if (action === 'rollback')
    compose('up', '-d', '--no-deps', '--pull', 'never', '--force-recreate', 'room-sense');
  if (action === 'restart') compose('restart', 'room-sense');
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const id = compose('ps', '-q', 'room-sense');
      if (!id || docker('inspect', '--format', '{{.Image}}', id) !== meta.ids[meta.image]) throw Error();
      for (const path of ['/healthz', '/readyz'])
        compose('exec', '-T', 'room-sense', 'node', 'scripts/probe.mjs', path);
      console.log(
        JSON.stringify({
          action,
          platform,
          image: meta.ids[meta.image],
          ready: true,
          at: new Date().toISOString(),
        }),
      );
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw Error('service did not become ready');
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await run(process.argv.slice(2));

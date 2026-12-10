import { it, expect } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { verify, record, checkEvidence } from '../../../scripts/client-release.mjs';
import { planBus, serverConfig } from '../src/infra.js';
import { parseConfig } from '../src/config.js';
const hash = (x: string) => createHash('sha256').update(x).digest('hex');
it('MC-29 separates bootstrap credentials and limits the runtime bus to approved subjects', () => {
  const cfg = parseConfig(
    JSON.stringify({ org: 'a', rooms: { '!test:x': { level: 'c1', encrypted: false, agents: ['@a:x'] } } }),
    'client',
  );
  const bus = planBus(cfg, 'RS_CLIENT');
  expect(bus.filters).toHaveLength(1);
  expect(bus.publish).not.toContain('dsh.org.>');
  expect(() => planBus(cfg, '>')).toThrow();
  expect(() => serverConfig(cfg, 'RS_CLIENT', 'x'.repeat(32), 'x'.repeat(32))).toThrow();
  const config = serverConfig(cfg, 'RS_CLIENT', 'x'.repeat(32), 'y'.repeat(32));
  expect(config.authorization.users[1]?.permissions?.publish.allow).toEqual(bus.publish);
});
it('MC-30 verifies ARM64 archive integrity and independent observation-only Compose defaults', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rs-release-'));
  try {
    const compose = await readFile('deploy/client.compose.yaml', 'utf8'),
      spec = parse(compose, { merge: true });
    expect(spec.services['room-sense'].environment).toMatchObject({
      RS_MODE: 'observe',
      RS_MATRIX_MODE: 'client',
    });
    expect(JSON.stringify(spec.services['room-sense'])).not.toMatch(
      /bootstrap|RS_HS_TOKEN|RS_AS_TOKEN|pg_root/,
    );
    for (const unit of Object.values(spec.services))
      expect(unit).toMatchObject({ platform: 'linux/arm64', pull_policy: 'never' });
    const hashes: Record<string, string> = {};
    for (const [file, body] of Object.entries({
      'images.tar': 'synthetic archive',
      'client.compose.yaml': compose,
      'client-release.mjs': 'test',
    })) {
      await writeFile(join(dir, file), body);
      hashes[file] = hash(body);
    }
    await writeFile(
      join(dir, 'manifest.json'),
      JSON.stringify({ platform: 'linux/arm64', image: 'room-sense:test', hashes }),
    );
    expect((await verify(dir)).image).toBe('room-sense:test');
    await writeFile(join(dir, 'images.tar'), 'corrupt');
    await expect(verify(dir)).rejects.toThrow('archive');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('MC-32 rejects unsigned, incomplete or tampered evidence and separates acceptance scopes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rs-signoff-'));
  try {
    const v = record('text', 'sha256:' + hash('build')),
      file = join(dir, 'evidence.json');
    expect(v.checks.every((c) => c.status === 'pending')).toBe(true);
    await writeFile(file, JSON.stringify(v));
    await expect(checkEvidence(dir)).rejects.toThrow();
    for (const x of v.checks) {
      x.status = 'passed';
      x.receiptSha256 = hash(x.id);
      await writeFile(join(dir, x.id + '.receipt'), x.id);
    }
    const complete = {
      ...v,
      accountHash: hash('a'),
      deviceHash: hash('d'),
      reviewerHash: hash('r'),
      generation: 1,
    };
    await writeFile(file, JSON.stringify(complete));
    expect(await checkEvidence(dir)).toBe('text');
    await writeFile(file, JSON.stringify({ ...complete, scope: 'encryption' }));
    await expect(checkEvidence(dir)).rejects.toThrow();
    await writeFile(file, JSON.stringify(complete));
    await writeFile(join(dir, 'A-01.receipt'), 'changed');
    await expect(checkEvidence(dir)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

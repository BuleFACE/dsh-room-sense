import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
it('MC-25 MC-26 restores pinned SDK stores and exchanges real encrypted text, reactions and attachments', () => {
  const root = mkdtempSync(join(tmpdir(), 'rs12-'));
  try {
    const out = execFileSync(
      process.execPath,
      ['--expose-gc', '--import', 'tsx', 'packages/room-sense/crypto-drill.ts', root],
      { encoding: 'utf8', timeout: 60000 },
    );
    expect(out).toContain('SDK_ROUNDTRIP_OK');
  } finally {
    rmSync(root, { force: true, recursive: true, maxRetries: 3 });
  }
}, 75000);

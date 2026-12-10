import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, lstat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { sealedData, type Cipher } from './secure.js';
import type { Database } from './db.js';
export interface KeySet {
  active: string;
  keys: Record<string, string>;
  legacy?: string;
}
export function keyring(config: KeySet): Cipher {
  const ciphers = new Map<string, Cipher>();
  for (const [name, raw] of Object.entries(config.keys)) {
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(name) || typeof raw !== 'string' || !/^[0-9a-f]{64}$/i.test(raw))
      throw Error('invalid key material');
    ciphers.set(name, sealedData(Buffer.from(raw, 'hex')));
  }
  const active = config.active;
  function get(id: string) {
    const c = ciphers.get(id);
    if (!c) throw Error('unknown key version');
    return c;
  }
  get(active);
  return {
    seal(context, plain) {
      return 'v2.' + active + '.' + get(active).seal(JSON.stringify([active, context]), plain);
    },
    open(context, blob) {
      if (config.legacy && blob.startsWith('v1.')) return get(config.legacy).open(context, blob);
      const m = /^v2\.([a-zA-Z0-9_-]{1,48})\.(v1\.[\w-]+)$/.exec(blob);
      if (!m) throw Error('invalid envelope');
      return get(m[1]!).open(JSON.stringify([m[1], context]), m[2]!);
    },
  };
}
export function nextKey(config: KeySet, name: string) {
  keyring(config);
  if (Object.hasOwn(config.keys, name)) throw Error('key already exists');
  const result = {
    ...config,
    active: name,
    keys: { ...config.keys, [name]: randomBytes(32).toString('hex') },
  };
  keyring(result);
  return result;
}
export function backupKeys(config: KeySet, org: string, wrappingKey: Buffer) {
  keyring(config);
  if (Object.values(config.keys).some((x) => Buffer.from(x, 'hex').equals(wrappingKey)))
    throw Error('independent wrapping key required');
  return sealedData(wrappingKey).seal('rs-key-backup/' + org, JSON.stringify(config));
}
export function restoreKeys(blob: string, org: string, wrappingKey: Buffer): KeySet {
  const config = JSON.parse(sealedData(wrappingKey).open('rs-key-backup/' + org, blob)) as KeySet;
  keyring(config);
  return config;
}
// Rows are locked before decrypting. A missing old key rolls back the entire operation.
export async function rotateStaging(db: Database, org: string, config: KeySet) {
  const c = keyring(config);
  return db.transaction(async (tx) => {
    let changed = 0;
    for (const kind of ['partial', 'held'] as const) {
      const q =
        kind === 'partial'
          ? "SELECT request_id,partial AS blob FROM sense.agent_run WHERE org=$1 AND partial<>'' FOR UPDATE"
          : "SELECT d.request_id,d.body AS blob FROM sense.outbound_delivery d JOIN sense.agent_run r USING(request_id) WHERE r.org=$1 AND d.status='held' AND d.body<>'' FOR UPDATE OF d";
      const { rows } = await tx.query<{ request_id: string; blob: string }>(q, [org]);
      for (const row of rows) {
        const context = row.request_id + '/' + kind;
        const plain = c.open(context, row.blob);
        if (row.blob.startsWith('v2.' + config.active + '.')) continue;
        await tx.query(
          kind === 'partial'
            ? 'UPDATE sense.agent_run SET partial=$2 WHERE request_id=$1'
            : 'UPDATE sense.outbound_delivery SET body=$2 WHERE request_id=$1',
          [row.request_id, c.seal(context, plain)],
        );
        changed++;
      }
    }
    return changed;
  });
}
// Only authenticated snapshots belonging to this device may be rewritten or retired.
export async function maintainSnapshot(
  db: Database,
  root: string,
  org: string,
  d: { agent: string; device: string },
  kind: 'sync' | 'token' | 'file',
  ref: string,
  config: KeySet,
  retireAfterDays?: number,
) {
  if (!/^[0-9a-f-]{36}$/.test(ref)) throw Error('bad reference');
  const file = join(root, ref),
    stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('invalid snapshot');
  const c = keyring(config),
    scope = JSON.stringify([org, d.agent, d.device, kind, ref]);
  const blob = await readFile(file, 'utf8'),
    plain = c.open(scope, blob);
  if (retireAfterDays !== undefined) {
    if (!Number.isSafeInteger(retireAfterDays) || retireAfterDays < 1) throw Error('invalid retention');
    if (Date.now() - stat.mtimeMs < retireAfterDays * 86400000) return 'retained';
    const used = await db.transaction((tx) =>
      tx.query(
        `SELECT 1 FROM sense.device_identity WHERE key_ref=$1 OR sync_ref=$1 UNION ALL
    SELECT 1 FROM sense.client_session WHERE key_ref=$1 OR sync_ref=$1 UNION ALL
    SELECT 1 FROM sense.room_attachment WHERE encryption->>'keyRef'=$1 UNION ALL SELECT 1 FROM sense.file_delivery WHERE key_ref=$1 LIMIT 1`,
        [ref],
      ),
    );
    if (used.rows.length) return 'retained';
    await unlink(file);
    return 'retired';
  }
  if (blob.startsWith('v2.' + config.active + '.')) return 'current';
  const temp = join(root, randomUUID() + '.new');
  await writeFile(temp, c.seal(scope, plain), { mode: 0o600, flag: 'wx', flush: true });
  await rename(temp, file);
  return 'rotated';
}

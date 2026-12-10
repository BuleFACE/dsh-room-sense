import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DeviceStore } from './device.js';
import type { Database } from './db.js';

export function sealedData(key: Buffer) {
  if (key.length !== 32) throw Error('expected 256-bit external key');
  const secret = Buffer.from(key);
  return {
    seal(context: string, plain: string) {
      const nonce = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', secret, nonce);
      c.setAAD(Buffer.from(context));
      const bytes = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
      return 'v1.' + Buffer.concat([nonce, c.getAuthTag(), bytes]).toString('base64url');
    },
    open(context: string, blob: string) {
      if (!/^v1\.[A-Za-z0-9_-]+$/.test(blob)) throw Error('unsealed data');
      const raw = Buffer.from(blob.slice(3), 'base64url');
      if (raw.length < 28) throw Error('invalid sealed data');
      const d = createDecipheriv('aes-256-gcm', secret, raw.subarray(0, 12));
      d.setAAD(Buffer.from(context));
      d.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
    },
  };
}
export type Cipher = ReturnType<typeof sealedData>;

// Immutable snapshots. PG advances its reference only after inbox commit.
export function deviceVault(
  root: string,
  org: string,
  cipher: Cipher,
  advance: (
    token: string,
    checkpoint: string | null,
    identity: { agent: string; device: string },
  ) => Promise<{
    trusted: boolean;
    events: Awaited<ReturnType<DeviceStore['sync']>>['events'];
    checkpoint: string;
  }>,
): DeviceStore & {
  saveFile: NonNullable<DeviceStore['saveFile']>;
  readToken(d: Parameters<DeviceStore['sync']>[0], ref: string): Promise<string>;
  readSync(d: Parameters<DeviceStore['sync']>[0], ref: string): Promise<string>;
  saveSync(d: Parameters<DeviceStore['sync']>[0], value: string): Promise<string>;
  file(d: Parameters<DeviceStore['sync']>[0], ref: string): Promise<Record<string, unknown>>;
} {
  const scope = (d: { agent: string; device: string }, kind: string, ref: string) =>
    JSON.stringify([org, d.agent, d.device, kind, ref]);
  async function save(d: Parameters<DeviceStore['sync']>[0], kind: string, value: string) {
    if (!value) throw Error('empty snapshot');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const ref = randomUUID();
    await writeFile(join(root, ref), cipher.seal(scope(d, kind, ref), value), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
    return ref;
  }
  async function load(d: Parameters<DeviceStore['sync']>[0], kind: string, ref: string) {
    if (!/^[0-9a-f-]{36}$/.test(ref)) throw Error('bad reference');
    return cipher.open(scope(d, kind, ref), await readFile(join(root, ref), 'utf8'));
  }
  return {
    readToken: (d, ref) => load(d, 'token', ref),
    readSync: (d, ref) => load(d, 'sync', ref),
    saveSync: (d, value) => save(d, 'sync', value),
    saveFile: (d, file) => save(d, 'file', JSON.stringify(file)),
    file: async (d, ref) => JSON.parse(await load(d, 'file', ref)),
    saveToken: (d, t) => save(d, 'token', t),
    async sync(d, key, previous) {
      const checkpoint = previous ? await load(d, 'sync', previous) : null;
      const batch = await advance(await load(d, 'token', key), checkpoint, d);
      if (!batch.trusted || !batch.checkpoint) throw Error('untrusted device state');
      if (batch.checkpoint === checkpoint && batch.events.length) throw Error('stale device state');
      if (previous && batch.checkpoint === checkpoint)
        return { trusted: true, events: [], nextRef: previous };
      return { trusted: true, events: batch.events, nextRef: await save(d, 'sync', batch.checkpoint) };
    },
  };
}
export async function expire(db: Database, org: string) {
  return db.transaction(async (tx) => {
    await tx.query(
      `UPDATE sense.room_attachment SET mxc=NULL,name='',encryption=NULL WHERE org=$1 AND (withdrawn OR expires_at<=now()) AND (mxc IS NOT NULL OR encryption IS NOT NULL)`,
      [org],
    );
    await tx.query(
      `UPDATE sense.room_event e SET content=NULL,attachments='[]' WHERE e.org=$1 AND e.attachments<>'[]'
    AND EXISTS(SELECT FROM sense.room_attachment a WHERE a.org=e.org AND a.room=e.room AND a.event_id=e.id AND a.expires_at<=now())`,
      [org],
    );
    await tx.query(
      `UPDATE sense.agent_run SET cancelled=true,partial='',pending_high=NULL,stop_reason='expired',remote_stop='pending',stopped_at=now()
   WHERE org=$1 AND expires_at<=now() AND NOT cancelled AND status IN ('running','unknown','submitting','frozen')`,
      [org],
    );
    await tx.query(
      `UPDATE sense.outbound_delivery d SET body='',status='expired' FROM sense.agent_run r WHERE r.org=$1 AND r.request_id=d.request_id AND d.status='held' AND r.expires_at<=now()`,
      [org],
    );
    await tx.query(
      `UPDATE sense.work w SET state='blocked',reason='expired',owner=NULL,locked_until=NULL FROM sense.agent_run r WHERE w.org=$1 AND w.request_id=r.request_id AND r.expires_at<=now() AND w.state NOT IN ('sent','blocked')`,
      [org],
    );
    await tx.query(
      `UPDATE sense.task_card c SET status='cancelled',cancel_reason='expired',updated_at=now() WHERE c.org=$1 AND c.status='pending' AND EXISTS(SELECT FROM sense.work w WHERE w.org=c.org AND w.room=c.room AND w.id=c.id AND w.reason='expired')`,
      [org],
    );
    await tx.query(
      `UPDATE sense.task_card SET status='pending',claim_event=NULL,updated_at=now() WHERE org=$1 AND status='claimed' AND updated_at<=now()-interval '30 minutes'`,
      [org],
    );
  });
}

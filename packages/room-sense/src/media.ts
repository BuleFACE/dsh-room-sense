import { createHash } from 'node:crypto';
import { matrixOrigin } from './device.js';
import { hash } from './inbox.js';
import type { Database } from './db.js';
import { selectFile, type Attachment, type Permission, type generateFile } from './evidence.js';

type Media = Attachment & {
  mxc: string;
  declared?: unknown;
  encryption?: { keyRef: string; cipherSha256: string };
};
function parseMxc(uri: string) {
  const match = /^mxc:\/\/([a-z0-9.-]+(?::\d{1,5})?)\/([a-z0-9_-]+)$/i.exec(uri);
  if (!match || match[1] === '.' || match[1] === '..') throw Error('invalid media reference');
  return encodeURIComponent(match[1]!) + '/' + encodeURIComponent(match[2]!);
}
export async function downloadFiles(
  ids: string[],
  resolve: () => Promise<{ files: Media[]; acl: Permission; encrypted: boolean }>,
  transport: {
    origin: string;
    token?: string;
    download?: (path: string) => Promise<Response>;
    request?: typeof fetch;
    decrypt?: (ref: string, bytes: Buffer) => Promise<Buffer>;
  },
) {
  if (!ids.length || ids.length > 3 || new Set(ids).size !== ids.length) throw Error('invalid selection');
  const out: Buffer[] = [];
  const snapshots: string[] = [];
  let remaining = 48 * 1024 * 1024;
  for (const id of ids) {
    const lookup = async () => {
      const { files, acl, encrypted } = await resolve();
      const file = selectFile(files, acl, { id }) as Media;
      if (encrypted && !file.encryption) throw Error('encrypted attachment required');
      return file;
    };
    const file = await lookup();
    const snapshot = JSON.stringify([
      file.org,
      file.room,
      file.thread,
      file.id,
      file.event,
      file.revision,
      file.mxc,
      file.encryption,
    ]);
    snapshots.push(snapshot);
    const limit = Math.min(remaining, 32 * 1024 * 1024);
    if (
      file.declared != null &&
      (!Number.isSafeInteger(file.declared) || Number(file.declared) < 0 || Number(file.declared) > limit)
    )
      throw Error('size limit');
    const path = parseMxc(file.mxc);
    const url = matrixOrigin(transport.origin) + '/_matrix/client/v1/media/download/' + path;
    if (!transport.download && !transport.token) throw Error('missing media credentials');
    const res = transport.download
      ? await transport.download(path)
      : await (transport.request ?? fetch)(url, {
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
          headers: { Authorization: 'Bearer ' + transport.token },
        });
    if (!res.ok || !res.body) throw Error('download failed');
    if (Number(res.headers.get('content-length')) > limit) {
      await res.body.cancel();
      throw Error('size limit');
    }
    const reader = res.body.getReader();
    let size = 0;
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw Error('size limit');
      }
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    let plain: Buffer = bytes;
    if (file.encryption) {
      if (
        !transport.decrypt ||
        !file.encryption.keyRef ||
        createHash('sha256').update(bytes).digest('hex') !== file.encryption.cipherSha256
      )
        throw Error('cipher verification failed');
      plain = await transport.decrypt(file.encryption.keyRef, bytes);
    }
    if (plain.length > limit) throw Error('size limit');
    remaining -= Math.max(size, plain.length);
    out.push(plain);
  }
  const final = await resolve();
  for (const [i, id] of ids.entries()) {
    const f = selectFile(final.files, final.acl, { id }) as Media;
    if (
      (final.encrypted && !f.encryption) ||
      JSON.stringify([f.org, f.room, f.thread, f.id, f.event, f.revision, f.mxc, f.encryption]) !==
        snapshots[i]
    )
      throw Error('attachment changed');
  }
  return out;
}

type Generated = ReturnType<typeof generateFile>;
type Target = {
  org: string;
  room: string;
  agent: string;
  thread: string | null;
  encrypted: boolean;
  requestId: string;
  part: number;
};
type Upload = { mxc: string; keyRef?: string };
interface Delivery {
  allowed: () => Promise<boolean>;
  upload: (file: Generated) => Promise<Upload>;
  send: (upload: Upload, txn: string, file: Generated) => Promise<string>;
  device?: {
    encryptUpload: (file: Generated) => Promise<Upload>;
    sendEncrypted: (upload: Upload, txn: string) => Promise<string>;
  };
}

// The caller binds each port to the approved agent and original thread. A crash after
// upload must not generate another Matrix event or expose a plaintext fallback.
export async function deliverFile(db: Database, t: Target, file: Generated, port: Delivery) {
  if (!t.requestId || !(await port.allowed())) throw Error('not authorized');
  if (
    file.bytes.length >= 10 * 1024 * 1024 ||
    createHash('sha256').update(file.bytes).digest('hex') !== file.sha256
  )
    throw Error('invalid file payload');
  if (t.encrypted && !port.device) throw Error('device required');
  const txn = hash(JSON.stringify([t.org, t.room, t.agent, t.thread, t.requestId, t.part]));
  const digest = hash(
    JSON.stringify([
      file.name,
      file.mime,
      createHash('sha256').update(file.bytes).digest('hex'),
      t.encrypted,
    ]),
  );
  const fetchRow = () =>
    db.transaction((tx) =>
      tx.query<{ digest: string; mxc: string; key_ref: string | null; event_id: string | null }>(
        'SELECT * FROM sense.file_delivery WHERE org=$1 AND txn=$2',
        [t.org, txn],
      ),
    );
  let row = (await fetchRow()).rows[0];
  if (!row) {
    const upload = t.encrypted ? await port.device!.encryptUpload(file) : await port.upload(file);
    parseMxc(upload.mxc);
    if (t.encrypted && !upload.keyRef) throw Error('missing encryption reference');
    await db.transaction((tx) =>
      tx.query(
        `INSERT INTO sense.file_delivery(org,txn,digest,mxc,key_ref)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [t.org, txn, digest, upload.mxc, upload.keyRef ?? null],
      ),
    );
    row = (await fetchRow()).rows[0];
  }
  if (!row || row.digest !== digest) throw Error('delivery conflict');
  if (row.event_id) return row.event_id;
  if (!(await port.allowed())) throw Error('delivery revoked');
  const info = { mxc: row.mxc, ...(row.key_ref ? { keyRef: row.key_ref } : {}) };
  const event = t.encrypted ? await port.device!.sendEncrypted(info, txn) : await port.send(info, txn, file);
  if (!event?.startsWith('$')) throw Error('unconfirmed delivery');
  await db.transaction((tx) =>
    tx.query('UPDATE sense.file_delivery SET event_id=$3 WHERE org=$1 AND txn=$2', [t.org, txn, event]),
  );
  return event;
}

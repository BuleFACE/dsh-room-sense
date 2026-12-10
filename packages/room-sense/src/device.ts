import type { MatrixEvent } from '../../gateway/src/http.js';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { hash, createInbox } from './inbox.js';

interface Device {
  agent: string;
  device: string;
}
export interface DeviceStore {
  saveFile?(identity: Device, descriptor: Record<string, unknown>): Promise<string>;
  // The vault must durably save access tokens and SDK state before returning opaque references.
  saveToken(identity: Device, token: string): Promise<string>;
  sync(
    identity: Device,
    keyRef: string,
    syncRef: string | null,
  ): Promise<{
    trusted: boolean;
    events: MatrixEvent[];
    nextRef: string;
  }>;
}
const active = new Set<string>();
export function shardFor(org: string, d: Device) {
  return parseInt(hash(JSON.stringify([org, d.agent, d.device])).slice(0, 8), 16) % 256;
}
export function matrixOrigin(input: string) {
  const url = new URL(input);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw Error('invalid Matrix origin');
  return url.origin;
}

// One device loop per identity in the T1 device process. No SDK state is stored in PG.
export async function syncDevice(
  db: Database,
  cfg: Config,
  d: Device,
  store: DeviceStore,
  credentials: { origin: string; asToken: string },
  request = fetch,
) {
  const rooms = Object.entries(cfg.rooms)
    .filter(([, r]) => r.agents.includes(d.agent))
    .map(([id]) => id);
  if (!rooms.length || !d.device.trim()) throw Error('unregistered device');
  const key = [cfg.org, d.agent, d.device];
  const identity = hash(JSON.stringify(key));
  if (active.has(identity)) throw Error('device already active');
  active.add(identity);
  try {
    const {
      rows: [state],
    } = await db.transaction((tx) =>
      tx.query<{ key_ref: string; sync_ref: string | null; version: number }>(
        'SELECT key_ref,sync_ref,version FROM sense.device_identity WHERE org=$1 AND agent=$2 AND device=$3',
        key,
      ),
    );
    let ref = state?.key_ref;
    if (!ref) {
      const response = await request(matrixOrigin(credentials.origin) + '/_matrix/client/v3/login', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: { Authorization: 'Bearer ' + credentials.asToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'm.login.application_service',
          identifier: { type: 'm.id.user', user: d.agent },
          device_id: d.device,
        }),
      });
      if (!response.ok) throw Error('device login failed');
      const login = (await response.json()) as Record<string, unknown>;
      if (
        login.user_id !== d.agent ||
        login.device_id !== d.device ||
        typeof login.access_token !== 'string' ||
        !login.access_token
      )
        throw Error('device identity mismatch');
      ref = await store.saveToken(d, login.access_token);
      if (!ref || ref === login.access_token) throw Error('invalid token reference');
      await db.transaction((tx) =>
        tx.query('INSERT INTO sense.device_identity(org,agent,device,shard,key_ref) VALUES($1,$2,$3,$4,$5)', [
          ...key,
          shardFor(cfg.org, d),
          ref,
        ]),
      );
    }
    const batch = await store.sync(d, ref, state?.sync_ref ?? null);
    if (batch.trusted && batch.nextRef === state?.sync_ref && !batch.events.length) return 0;
    if (!batch.trusted || !batch.nextRef || batch.nextRef === state?.sync_ref)
      throw Error('invalid device checkpoint');
    const events: MatrixEvent[] = [];
    const protectedFiles = new Map<string, { keyRef: string; cipherSha256: string }>();
    for (const event of batch.events.filter((e) => rooms.includes(e.room_id))) {
      const descriptor = event.content.file as Record<string, unknown> | undefined;
      if (!descriptor || !store.saveFile) {
        events.push(event);
        continue;
      }
      const sha = (descriptor.hashes as { sha256?: string })?.sha256;
      if (
        !cfg.rooms[event.room_id]?.encrypted ||
        event.type !== 'm.room.message' ||
        event.content.msgtype !== 'm.file' ||
        typeof descriptor.url !== 'string' ||
        !/^mxc:\/\/[a-zA-Z0-9.:-]+\/[\w-]+$/.test(descriptor.url) ||
        typeof sha !== 'string' ||
        !/^[A-Za-z0-9+/]{43}=?$/.test(sha) ||
        Buffer.from(sha, 'base64').length !== 32
      )
        throw Error('invalid protected attachment');
      const keyRef = await store.saveFile(d, descriptor);
      if (!/^[A-Za-z0-9_-]{12,128}$/.test(keyRef)) throw Error('invalid media key reference');
      const body = event.content.filename ?? event.content.body;
      if (typeof body !== 'string') throw Error('invalid filename');
      events.push({
        ...event,
        content: {
          msgtype: 'm.file',
          body,
          url: descriptor.url,
          'm.relates_to': event.content['m.relates_to'],
        },
      });
      protectedFiles.set(JSON.stringify([event.room_id, event.event_id]), {
        keyRef,
        cipherSha256: Buffer.from(sha, 'base64').toString('hex'),
      });
    }
    const txn = hash(JSON.stringify([identity, state?.version ?? 0, batch.nextRef]));
    await createInbox(db, cfg)(txn, events, { events }, 'device', async (tx) => {
      for (const [ref, encryption] of protectedFiles) {
        const [room, id] = JSON.parse(ref);
        await tx.query(
          'UPDATE sense.room_attachment SET encryption=$4 WHERE org=$1 AND room=$2 AND event_id=$3 AND NOT withdrawn AND encryption IS NULL',
          [cfg.org, room, id, JSON.stringify(encryption)],
        );
      }
      const { rows } = await tx.query(
        `UPDATE sense.device_identity SET sync_ref=$4,version=version+1
        WHERE org=$1 AND agent=$2 AND device=$3 AND version=$5 RETURNING version`,
        [...key, batch.nextRef, state?.version ?? 0],
      );
      if (!rows.length) throw Error('stale sync version');
    });
    return events.length;
  } finally {
    active.delete(identity);
  }
}

type Interaction =
  | { kind: 'typing'; on: boolean }
  | { kind: 'read'; event: string }
  | { kind: 'reaction'; event: string; emoji: string; txn: string };
export async function interact(
  cfg: Config,
  room: string,
  agent: string,
  action: Interaction,
  ports: {
    allowed: () => Promise<boolean>;
    as: (action: Interaction) => Promise<void>;
    encryptedReaction?: (action: Extract<Interaction, { kind: 'reaction' }>) => Promise<void>;
    audit: (reason: string) => void;
  },
) {
  if (
    !Object.hasOwn(cfg.rooms, room) ||
    !cfg.rooms[room]!.agents.includes(agent) ||
    !(await ports.allowed())
  ) {
    ports.audit('unauthorized');
    throw Error('unauthorized');
  }
  if (cfg.rooms[room]!.encrypted && action.kind === 'reaction') {
    if (!ports.encryptedReaction) {
      ports.audit('device_required');
      throw Error('device required');
    }
    return ports.encryptedReaction(action);
  }
  return ports.as(action);
}

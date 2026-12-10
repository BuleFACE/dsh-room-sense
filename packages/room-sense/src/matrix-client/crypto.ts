import { mkdir, lstat, readFile } from 'node:fs/promises';
import type { Config } from '../config.js';
import { join } from 'node:path';
import sdk from '@matrix-org/matrix-sdk-crypto-nodejs';
import { hash, canonical } from '../inbox.js';
import { object, nonempty, type Json } from './api.js';
import type { MatrixApi } from './api.js';

export interface Pin {
  agent: string;
  device: string;
  ed25519: string;
  curve25519: string;
}
export type CryptoSettings = { room: string; store: string; passphraseFile: string; pins: Pin[] };
export async function restoreObserver(cfg: Config, api: MatrixApi, settings: CryptoSettings) {
  const { room, pins, store, passphraseFile } = settings,
    policy = cfg.rooms[room];
  if (
    !policy?.encrypted ||
    !policy.client ||
    policy.agents.length !== 1 ||
    !policy.agents.includes(api.account.agent) ||
    Object.keys(cfg.rooms).length !== 1 ||
    !Array.isArray(pins) ||
    canonical([...new Set(pins.map((p) => p.agent))].sort()) !==
      canonical([...policy.agents, ...policy.client.members].sort())
  )
    throw Error('unapproved crypto scope');
  const device = await TrustedDevice.restore(
    store,
    cfg.org,
    api,
    (await readFile(passphraseFile, 'utf8')).trim(),
    pins,
  );
  return { room, device };
}
type Request = Awaited<ReturnType<sdk.OlmMachine['outgoingRequests']>>[number];
type Transport = Pick<MatrixApi, 'call' | 'account'>;
// The binding exports runtime enum objects but declares ambient const enums.
const binding = sdk as unknown as {
  StoreType: { Sqlite: sdk.StoreType };
  HistoryVisibility: { Joined: sdk.HistoryVisibility };
  RequestType: Record<'KeysUpload' | 'KeysQuery' | 'KeysClaim' | 'ToDevice', sdk.RequestType>;
};
const uid = (x: string) => new sdk.UserId(x);
function directory(root: string, org: string, d: Pick<Pin, 'agent' | 'device'>) {
  return join(root, hash(canonical([org, d.agent, d.device])));
}
function identity(m: sdk.OlmMachine): Pin {
  return {
    agent: m.userId.toString(),
    device: m.deviceId.toString(),
    ed25519: m.identityKeys.ed25519.toBase64(),
    curve25519: m.identityKeys.curve25519.toBase64(),
  };
}
async function machine(path: string, d: Pick<Pin, 'agent' | 'device'>, passphrase: string) {
  if (passphrase.length < 32) throw Error('weak SDK store passphrase');
  return sdk.OlmMachine.initialize(
    uid(d.agent),
    new sdk.DeviceId(d.device),
    path,
    passphrase,
    binding.StoreType.Sqlite,
  );
}
// Enrollment is an explicit, offline, create-only operation. No reset on restore.
export async function enroll(
  root: string,
  org: string,
  d: Pick<Pin, 'agent' | 'device'>,
  passphrase: string,
) {
  const path = directory(root, org, d);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(path, { mode: 0o700 });
  const olm = await machine(path, d, passphrase);
  try {
    return identity(olm);
  } finally {
    olm.close();
  }
}
export class TrustedDevice {
  private constructor(
    private olm: sdk.OlmMachine,
    private api: Transport,
    private pins: Pin[],
  ) {}
  static async restore(root: string, org: string, api: Transport, passphrase: string, pins: Pin[]) {
    const d = api.account,
      path = directory(root, org, d);
    const file = await lstat(join(path, 'matrix-sdk-crypto.sqlite3'));
    if (!(await lstat(path)).isDirectory() || !file.isFile() || file.size < 512)
      throw Error('missing SDK store');
    if (
      !pins.length ||
      new Set(pins.map((p) => canonical([p.agent, p.device]))).size !== pins.length ||
      pins.some((p) => ![p.curve25519, p.ed25519].every((x) => /^[A-Za-z0-9+/]{43}$/.test(x)))
    )
      throw Error('invalid trust list');
    const olm = await machine(path, d, passphrase);
    if (!pins.some((p) => canonical(p) === canonical(identity(olm)))) {
      olm.close();
      throw Error('device identity changed');
    }
    return new TrustedDevice(olm, api, structuredClone(pins));
  }
  close() {
    this.olm.close();
  }
  private pin(user: string, device: string) {
    const p = this.pins.find((x) => x.agent === user && x.device === device);
    if (!p) throw Error('unapproved device');
    return p;
  }
  private async exchange(r: Request) {
    const body = object(JSON.parse(r.body));
    let reply: Json;
    switch (r.type) {
      case binding.RequestType.KeysUpload:
        reply = await this.api.call('v3/keys/upload', 'POST', body);
        break;
      case binding.RequestType.KeysQuery: {
        const requested = Object.keys(object(body.device_keys));
        if (!requested.length || requested.some((id) => !this.pins.some((p) => p.agent === id)))
          throw Error('unexpected key query');
        reply = await this.api.call('v3/keys/query', 'POST', body);
        const keys = object(reply.device_keys);
        if (
          Object.keys(object(reply.failures ?? {})).length ||
          Object.keys(keys).some((id) => !requested.includes(id))
        )
          throw Error('incomplete keys');
        for (const id of requested) {
          const devices = object(keys[id]);
          if (Object.keys(devices).length !== this.pins.filter((x) => x.agent === id).length)
            throw Error('device list changed');
          for (const [device, v] of Object.entries(devices)) {
            const p = this.pin(id, device),
              k = object(v),
              pub = object(k.keys);
            if (
              k.user_id !== id ||
              k.device_id !== device ||
              pub['ed25519:' + device] !== p.ed25519 ||
              pub['curve25519:' + device] !== p.curve25519
            )
              throw Error('key mismatch');
          }
        }
        break;
      }
      case binding.RequestType.KeysClaim:
        reply = await this.api.call('v3/keys/claim', 'POST', body);
        break;
      case binding.RequestType.ToDevice: {
        if (!('eventType' in r) || r.eventType !== 'm.room.encrypted') throw Error('unexpected device event');
        for (const [id, devices] of Object.entries(object(body.messages)))
          for (const device of Object.keys(object(devices))) this.pin(id, device);
        reply = await this.api.call(
          'v3/sendToDevice/m.room.encrypted/' + encodeURIComponent(r.txnId),
          'PUT',
          body,
        );
        break;
      }
      default:
        throw Error('unsupported SDK request');
    }
    if (!(await this.olm.markRequestAsSent(r.id, r.type, JSON.stringify(reply))))
      throw Error('SDK acknowledgement missing');
  }
  // Feed only the caller's sync batch. The SDK never starts a second poller.
  async receive(batch: Json) {
    const lists = object(batch.device_lists ?? {}),
      events = object(batch.to_device ?? {}).events ?? [];
    const users = (x: unknown) =>
      Array.isArray(x) ? x.filter((id) => this.pins.some((p) => p.agent === id)).map(uid) : [];
    if (!Array.isArray(events)) throw Error('bad device batch');
    const encrypted = events.filter(
      (e) =>
        e?.type === 'm.room.encrypted' &&
        this.pins.some((p) => p.agent === e.sender && p.curve25519 === e.content?.sender_key),
    );
    await this.olm.receiveSyncChanges(
      JSON.stringify(encrypted),
      new sdk.DeviceLists(users(lists.changed), users(lists.left)),
      object(batch.device_one_time_keys_count ?? {}) as Record<string, number>,
      Array.isArray(batch.device_unused_fallback_key_types) ? batch.device_unused_fallback_key_types : [],
    );
    for (const r of await this.olm.outgoingRequests()) await this.exchange(r);
  }
  async encrypt(room: string, users: string[], type: 'm.room.message' | 'm.reaction', content: Json) {
    const allowed = [...new Set(this.pins.map((p) => p.agent))].sort();
    if (canonical([...users].sort()) !== canonical(allowed)) throw Error('audience mismatch');
    const ids = allowed.map(uid),
      rid = new sdk.RoomId(room);
    await this.olm.updateTrackedUsers(ids);
    await this.exchange(this.olm.queryKeysForUsers(ids));
    for (const p of this.pins)
      if (p.agent !== this.api.account.agent || p.device !== this.api.account.device) {
        if (!(await this.olm.getDevice(uid(p.agent), new sdk.DeviceId(p.device), 0)))
          throw Error('missing device');
      }
    const claim = await this.olm.getMissingSessions(ids);
    if (claim) await this.exchange(claim);
    if (await this.olm.getMissingSessions(ids)) throw Error('missing session');
    const settings = new sdk.EncryptionSettings();
    settings.historyVisibility = binding.HistoryVisibility.Joined;
    settings.rotationPeriodMessages = 1n;
    for (const req of await this.olm.shareRoomKey(rid, ids, settings)) await this.exchange(req);
    const result = object(JSON.parse(await this.olm.encryptRoomEvent(rid, type, JSON.stringify(content))));
    if (result.algorithm !== 'm.megolm.v1.aes-sha2' || !nonempty(result.ciphertext))
      throw Error('invalid ciphertext');
    return result;
  }
  // The caller holds the account lease and resolves the current approved audience at both boundaries.
  async send(
    room: string,
    txn: string,
    type: 'm.room.message' | 'm.reaction',
    content: Json,
    authorize: () => Promise<string[]>,
  ) {
    if (!/^![^/?#\s]+$/.test(room) || !/^[a-zA-Z0-9_-]{1,128}$/.test(txn))
      throw Error('invalid encrypted target');
    const users = [...(await authorize())].sort();
    const cipher = await this.encrypt(room, users, type, content);
    if (canonical(users) !== canonical([...(await authorize())].sort())) throw Error('audience changed');
    const result = await this.api.call(
      'v3/rooms/' + encodeURIComponent(room) + '/send/m.room.encrypted/' + txn,
      'PUT',
      cipher,
    );
    if (!nonempty(result.event_id) || !/^\$\S+$/.test(result.event_id))
      throw Error('missing encrypted receipt');
    return result.event_id;
  }
  async decrypt(room: string, event: Json) {
    if (event.room_id !== room || event.type !== 'm.room.encrypted' || !nonempty(event.sender))
      throw Error('wrong envelope');
    const result = await this.olm.decryptRoomEvent(JSON.stringify(event), new sdk.RoomId(room));
    const device = result.senderDevice?.toString();
    if (!device || result.sender?.toString() !== event.sender || result.forwardingCurve25519KeyChain.length)
      throw Error('unknown sender');
    const pin = this.pin(event.sender, device);
    if (pin.ed25519 !== result.senderClaimedEd25519Key || pin.curve25519 !== result.senderCurve25519Key)
      throw Error('untrusted sender');
    const clear = object(JSON.parse(result.event));
    if (!['m.room.message', 'm.reaction'].includes(String(clear.type))) throw Error('unsupported plaintext');
    return { type: clear.type, content: object(clear.content) };
  }
}
export function encryptFile(bytes: Uint8Array) {
  const file = sdk.Attachment.encrypt(bytes);
  return { bytes: Buffer.from(file.encryptedData), info: object(JSON.parse(file.mediaEncryptionInfo!)) };
}
export function decryptFile(bytes: Uint8Array, info: Json) {
  return Buffer.from(sdk.Attachment.decrypt(new sdk.EncryptedAttachment(bytes, JSON.stringify(info))));
}

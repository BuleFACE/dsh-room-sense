import { randomUUID } from 'node:crypto';
import type { Config } from '../config.js';
import type { CryptoSettings, restoreObserver } from './crypto.js';
import type { Ports } from '../worker.js';
import { permits } from '../material.js';
import type { Database, Sql } from '../db.js';
import { canonical, createInbox, hash } from '../inbox.js';
import { scoped, type Work } from '../planner.js';
import { permissionGate } from '../controls.js';
import { fingerprint, localGrant, updateFacts, type Facts } from './policy.js';
import type { interact } from '../device.js';
import type { deviceVault } from '../secure.js';
import { MatrixApi, nonempty, object } from './api.js';
import { events, nextBatch, type Checkpoint } from './sync.js';
import type { MatrixEvent } from '../../../gateway/src/http.js';

type Vault = ReturnType<typeof deviceVault>;
type State = {
  device: string;
  generation: string;
  version: string;
  key_ref: string | null;
  sync_ref: string | null;
};
export class LostOwner extends Error {}
export class ClientSession {
  private checkpoint: Checkpoint = { rooms: {} };
  private ref: string | null = null;
  private owner = '';
  private version = '';
  private polling = false;
  private last = 0;
  private alert = '';
  private async notify(reason: string) {
    if (reason === this.alert) return;
    const payload = JSON.stringify({
      event: 'matrix_client',
      account: hash(canonical(this.key)).slice(0, 16),
      status: reason || 'recovered',
    });
    console.error(payload);
    // Keep notification failures independent of the already committed sync cursor.
    try {
      await this.db.transaction((tx) => tx.query("SELECT pg_notify('roomsense_client_alert',$1)", [payload]));
      this.alert = reason;
    } catch {
      console.error('[sense] client alert unavailable');
    }
  }
  private readonly key: string[];
  private observer: Awaited<ReturnType<typeof restoreObserver>> | undefined;
  close() {
    this.observer?.device.close();
    this.observer = undefined;
  }
  constructor(
    private db: Database,
    private cfg: Config,
    readonly api: MatrixApi,
    private vault: Vault,
    private activeRoom?: string | string[],
    private pilot = false,
    private crypto?: CryptoSettings,
  ) {
    this.key = [cfg.org, api.account.agent];
    if (Array.isArray(activeRoom)) {
      if (
        activeRoom.some(
          (id) =>
            !cfg.rooms[id]?.client?.production ||
            !cfg.rooms[id]!.agents.includes(api.account.agent) ||
            (cfg.rooms[id]!.encrypted && crypto?.room !== id),
        )
      )
        throw Error('invalid active rooms');
    } else if (
      activeRoom &&
      (!cfg.rooms[activeRoom]?.agents.includes(api.account.agent) ||
        cfg.rooms[activeRoom]!.encrypted ||
        (pilot && !cfg.rooms[activeRoom]!.client))
    )
      throw Error('invalid isolated room');
  }
  proactive(room: string) {
    return (
      Array.isArray(this.activeRoom) && this.active(room) && this.cfg.rooms[room]?.client?.proactive === true
    );
  }
  active(room: string) {
    return Array.isArray(this.activeRoom) ? this.activeRoom.includes(room) : this.activeRoom === room;
  }
  get ready() {
    return (
      !!this.last &&
      (!this.pilot ||
        (Array.isArray(this.activeRoom) ? this.activeRoom : [this.activeRoom!]).every(
          (id) => !!this.checkpoint.rooms[id]?.scope,
        )) &&
      Date.now() - this.last < 90000 &&
      !this.api.signal.aborted &&
      !this.checkpoint.reset &&
      !Object.values(this.checkpoint.rooms).some((s) => s.frozen || s.gap)
    );
  }
  private readyFor(room: string) {
    if (!Array.isArray(this.activeRoom)) return this.ready;
    const local = this.checkpoint.rooms[room];
    return (
      this.active(room) &&
      !!local?.scope &&
      !local.frozen &&
      !local.gap &&
      !this.checkpoint.reset &&
      Date.now() - this.last < 90000 &&
      !this.api.signal.aborted
    );
  }
  private async check(tx: Sql) {
    this.api.signal.throwIfAborted();
    const result = await tx.query(
      'SELECT 1 FROM sense.client_session WHERE org=$1 AND agent=$2 AND generation=$3 AND version=$4 FOR UPDATE',
      [...this.key, this.owner, this.version],
    );
    if (!result.rows.length) {
      this.last = 0;
      throw new LostOwner();
    }
  }
  // Only call after acquiring the account advisory lock on a dedicated PG connection.
  async open() {
    this.last = 0;
    const d = this.api.account;
    if (d.firstBind) {
      const saved = await this.db.transaction((tx) =>
        tx.query<{ device: string }>(
          'SELECT device FROM sense.client_session WHERE org=$1 AND agent=$2 AND origin=$3',
          [...this.key, this.api.origin],
        ),
      );
      d.device = saved.rows[0]?.device ?? 'RS_' + randomUUID();
    }
    const {
      rows: [row],
    } = await this.db.transaction((tx) =>
      tx.query<State>(
        `INSERT INTO sense.client_session AS c(org,agent,origin,device) VALUES($1,$2,$3,$4)
 ON CONFLICT(org,agent) DO UPDATE SET generation=c.generation+1,status='starting'
 WHERE c.origin=excluded.origin AND (c.device=excluded.device OR (c.device=$5 AND NOT EXISTS (
   SELECT 1 FROM sense.client_delivery d WHERE d.org=c.org AND d.agent=c.agent AND d.event_id IS NULL)))
 RETURNING device,generation,version,key_ref,sync_ref`,
        [...this.key, this.api.origin, d.device, d.previousDevice ?? null],
      ),
    );
    if (!row) throw Error('account migration requires review');
    this.owner = String(row.generation);
    this.version = String(row.version);
    let migrating = row.device !== d.device;
    const saved = !migrating && row.key_ref ? await this.vault.readToken(d, row.key_ref) : undefined;
    if (this.crypto && !this.observer) {
      if (this.activeRoom && !Array.isArray(this.activeRoom)) throw Error('encrypted observation only');
      this.observer = await (await import('./crypto.js')).restoreObserver(this.cfg, this.api, this.crypto);
    }
    await this.api.authenticate(saved, async (snapshot) => {
      const key = await this.vault.saveToken(d, snapshot);
      await this.db.transaction(async (tx) => {
        if (migrating) {
          const switched = await tx.query(
            `UPDATE sense.client_session SET device=$3,key_ref=$4,sync_ref=NULL
             WHERE org=$1 AND agent=$2 AND generation=$5 AND device=$6 AND NOT EXISTS
             (SELECT 1 FROM sense.client_delivery WHERE org=$1 AND agent=$2 AND event_id IS NULL) RETURNING agent`,
            [...this.key, d.device, key, this.owner, row.device],
          );
          if (!switched.rows.length) throw new LostOwner();
          await tx.query(
            'UPDATE sense.client_visibility SET eligible=false,scope=NULL WHERE org=$1 AND agent=$2',
            this.key,
          );
          return;
        }
        const updated = await tx.query(
          'UPDATE sense.client_session SET key_ref=$3 WHERE org=$1 AND agent=$2 AND generation=$4 AND device=$5 RETURNING agent',
          [...this.key, key, this.owner, d.device],
        );
        if (!updated.rows.length) throw new LostOwner();
      });
    });
    this.ref = migrating ? null : row.sync_ref;
    migrating = false;
    this.checkpoint = this.ref ? JSON.parse(await this.vault.readSync(d, this.ref)) : { rooms: {} };
    await this.db.transaction(async (tx) => {
      await this.check(tx);
      await tx.query("UPDATE sense.client_session SET status='syncing' WHERE org=$1 AND agent=$2", this.key);
    });
  }
  async status(value: string) {
    this.last = 0;
    await this.notify(value);
    await this.db.transaction((tx) =>
      tx.query(
        'UPDATE sense.client_session SET status=$4,errors=errors+1 WHERE org=$1 AND agent=$2 AND generation=$3',
        [...this.key, this.owner, value],
      ),
    );
  }
  async poll() {
    if (this.polling || !this.owner) throw Error('session not available');
    this.polling = true;
    try {
      await this.db.transaction((tx) => this.check(tx));
      const { next, entries, discovery, ephemeral } = await nextBatch(
        this.api,
        this.cfg,
        this.checkpoint,
        this.observer && { ...this.observer, business: this.active(this.observer.room) },
      );
      const d = this.api.account;
      const frozen = await this.db.transaction((tx) =>
        tx.query<{ room: string; version: string; reason: string }>(
          'SELECT room,version,reason FROM sense.client_freeze WHERE org=$1 AND agent=$2',
          this.key,
        ),
      );
      const blocked = new Set<string>();
      for (const row of frozen.rows) {
        const local = next.rooms[row.room];
        if (
          row.reason === 'encrypted' ||
          Number(row.version) >= (this.cfg.rooms[row.room]?.client?.version ?? 0)
        ) {
          blocked.add(row.room);
          if (local) local.frozen = row.reason;
        }
      }
      for (const item of discovery) {
        const state = next.rooms[item.room];
        if (state?.frozen) {
          item.status = state.frozen;
          this.last = 0;
          continue;
        }
        if (item.status === 'approved' && !blocked.has(item.room)) {
          await this.db.transaction((tx) => this.check(tx));
          const joined = await this.api.call('v3/join/' + encodeURIComponent(item.room), 'POST', {});
          if (joined.room_id !== item.room) throw Error('join mismatch');
          item.status = 'joining';
        }
      }
      // Keep Matrix file keys exclusively in device-scoped sealed snapshots.
      const encryptedFiles = new Map<string, { keyRef: string; cipherSha256: string }>();
      for (const { event } of entries) {
        if (
          this.observer?.room !== event.room_id ||
          !event.content.file ||
          typeof event.content.file !== 'object' ||
          Array.isArray(event.content.file) ||
          event.content.msgtype !== 'm.file' ||
          next.rooms[event.room_id]?.frozen
        )
          continue;
        const { url, ...info } = object(event.content.file);
        const digest = (info.hashes as Record<string, unknown> | undefined)?.sha256;
        if (
          !nonempty(url) ||
          !/^mxc:\/\/[a-zA-Z0-9.:-]+\/[\w-]+$/.test(url) ||
          !nonempty(digest) ||
          !/^[A-Za-z0-9+/]{43}=?$/.test(digest) ||
          info.v !== 'v2' ||
          !this.cfg.rooms[event.room_id]?.client?.media?.includes('analyze')
        )
          continue;
        const keyRef = await this.vault.saveFile(d, info);
        encryptedFiles.set(event.event_id, {
          keyRef,
          cipherSha256: Buffer.from(digest, 'base64').toString('hex'),
        });
      }
      const checkpoint = JSON.stringify(next);
      const syncRef =
        this.ref && checkpoint === JSON.stringify(this.checkpoint)
          ? this.ref
          : await this.vault.saveSync(d, checkpoint);
      const degraded = next.reset || Object.values(next.rooms).some((s) => s.frozen || s.gap);
      const txnId = hash(JSON.stringify([...this.key, d.device, this.version, next.since, syncRef]));
      const result = await this.db.transaction(async (tx) => {
        await this.check(tx);
        for (const item of discovery)
          await tx.query(
            `INSERT INTO sense.client_room(org,agent,room,status,inviter) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(org,agent,room) DO UPDATE SET status=excluded.status,inviter=excluded.inviter,updated_at=clock_timestamp()`,
            [...this.key, item.room, item.status, item.inviter ?? null],
          );
        const events: MatrixEvent[] = [],
          eligible = new Set<string>();
        await tx.query('LOCK TABLE sense.matrix_transaction IN SHARE ROW EXCLUSIVE MODE');
        for (const { event, silent, baseline, txn } of entries) {
          if (next.rooms[event.room_id]?.frozen) continue;
          if (!['m.room.message', 'm.room.redaction', 'm.reaction'].includes(event.type)) continue;
          const key = [this.cfg.org, event.room_id, event.event_id],
            digest = hash(canonical(event));
          const known = await tx.query<{ digest: string }>(
            `INSERT INTO sense.client_event AS e(org,room,id,digest) VALUES($1,$2,$3,$4)
 ON CONFLICT(org,room,id) DO UPDATE SET digest=e.digest RETURNING digest`,
            [...key, digest],
          );
          if (known.rows[0]!.digest !== digest) {
            await tx.query(
              "INSERT INTO sense.quarantine(org,reason,digest) VALUES($1,'client_conflict',$2) ON CONFLICT DO NOTHING",
              [this.cfg.org, digest],
            );
            continue;
          }
          if (txn && event.sender === d.agent && event.type === 'm.room.message') {
            await tx.query(
              `UPDATE sense.client_delivery SET event_id=$1
              WHERE org=$2 AND agent=$3 AND room=$4 AND device=$5 AND txn=$6 AND digest=$7 AND event_id IS NULL`,
              [event.event_id, ...this.key, event.room_id, d.device, txn, hash(canonical(event.content))],
            );
          }
          const active =
            !silent &&
            this.active(event.room_id) &&
            !next.reset &&
            (Array.isArray(this.activeRoom) ? !next.rooms[event.room_id]?.gap : !degraded);
          const history =
            baseline &&
            this.active(event.room_id) &&
            Array.isArray(this.activeRoom) &&
            this.cfg.rooms[event.room_id]?.client?.history;
          const scope = active || history ? next.rooms[event.room_id]?.scope : null;
          const seen = await tx.query(
            'INSERT INTO sense.client_visibility(org,room,id,agent,eligible,scope) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id',
            [...key, d.agent, active, scope ?? null],
          );
          if (!seen.rows.length || baseline) continue;
          if (encryptedFiles.has(event.event_id)) {
            const { file, ...content } = event.content;
            events.push({ ...event, content: { ...content, url: object(file).url } });
          } else events.push(event);
          if (active) eligible.add(JSON.stringify([event.room_id, event.event_id]));
        }
        const transaction = { events, ephemeral: ephemeral.filter((e) => !blocked.has(String(e.room_id))) };
        if (events.length || ephemeral.length)
          await createInbox(scoped(tx), this.cfg, { agent: d.agent, eligible })(
            txnId,
            events,
            transaction,
            'device',
          );
        for (const [id, encryption] of encryptedFiles)
          await tx.query(
            `UPDATE sense.room_attachment SET encryption=$4
            WHERE org=$1 AND room=$2 AND event_id=$3 AND ordinal=0 AND encryption IS NULL AND NOT withdrawn`,
            [this.cfg.org, this.observer!.room, id, JSON.stringify(encryption)],
          );
        this.api.signal.throwIfAborted();
        const update = await tx.query<{ version: string }>(
          `UPDATE sense.client_session SET sync_ref=$5,status=$6,version=version+1,last_sync=clock_timestamp(),errors=0,gaps=$7
 WHERE org=$1 AND agent=$2 AND generation=$3 AND version=$4 RETURNING version`,
          [
            ...this.key,
            this.owner,
            this.version,
            syncRef,
            degraded
              ? 'degraded'
              : Array.isArray(this.activeRoom)
                ? 'production'
                : this.pilot
                  ? 'pilot'
                  : 'observing',
            Object.values(next.rooms).filter(
              (r) => r.gap || r.frozen === 'discontinuous' || r.frozen === 'unrecoverable',
            ).length,
          ],
        );
        if (!update.rows.length) throw new LostOwner();
        return { version: String(update.rows[0]!.version), count: events.length };
      });
      this.checkpoint = next;
      this.version = result.version;
      this.ref = syncRef;
      this.last = Date.now();
      await this.notify(
        next.reset
          ? 'reset'
          : (Object.values(next.rooms).find((s) => s.frozen)?.frozen ?? (degraded ? 'sync_gap' : '')),
      );
      return result.count;
    } finally {
      this.polling = false;
    }
  }
  async authorize(w: Work, action: 'message' | 'reaction' = 'message') {
    const room = this.cfg.rooms[w.room],
      local = this.checkpoint.rooms[w.room];
    if (
      !this.pilot ||
      !this.active(w.room) ||
      !this.readyFor(w.room) ||
      !room?.client ||
      !local?.scope ||
      w.org !== this.cfg.org ||
      w.agent !== this.api.account.agent ||
      (room.encrypted && this.observer?.room !== w.room)
    )
      throw Error('inactive client');
    const key = [...this.key, w.room, room.client.version];
    await this.db.transaction(async (tx) => {
      await this.check(tx);
      const frozen = await tx.query(
        "SELECT 1 FROM sense.client_freeze WHERE org=$1 AND agent=$2 AND room=$3 AND (version>=$4 OR reason='encrypted')",
        key,
      );
      if (frozen.rows.length) throw Error('review required');
    });
    const grant = await localGrant(this.db, this.cfg, w, local.scope, Array.isArray(this.activeRoom));
    const { state } = await this.api.call('v3/rooms/' + encodeURIComponent(w.room) + '/state');
    if (!Array.isArray(state)) throw Error('state unavailable');
    const f: Facts = { members: {} };
    const encryption = state.filter((e) => e.type === 'm.room.encryption');
    const validEncryption =
      encryption.length === 1 &&
      encryption[0].state_key === '' &&
      encryption[0].content?.algorithm === 'm.megolm.v1.aes-sha2';
    const reason =
      room.encrypted && !validEncryption
        ? 'encryption_changed'
        : updateFacts(
            f,
            room.encrypted ? state.filter((e) => e.type !== 'm.room.encryption') : state,
            w.agent,
            w.room,
            room,
          );
    if (reason || fingerprint(room, f) !== local.scope) {
      this.last = 0;
      await this.db.transaction((tx) =>
        tx.query(
          `INSERT INTO sense.client_freeze(org,agent,room,version,reason) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(org,agent,room) DO UPDATE SET version=greatest(sense.client_freeze.version,excluded.version),reason=excluded.reason WHERE sense.client_freeze.reason<>'encrypted'`,
          [...key, reason ?? 'state_changed'],
        ),
      );
      throw Error('unsafe room state');
    }
    if (action === 'reaction' && f.power!.own < f.power!.reaction) throw Error('reaction denied');
    await this.db.transaction((tx) => this.check(tx));
    if (!this.readyFor(w.room) || this.checkpoint.rooms[w.room]?.scope !== local.scope)
      throw Error('stale authorization');
    return grant;
  }
  async history(w: Work, id: string) {
    const room = this.cfg.rooms[w.room];
    if (!room?.client?.history || room.encrypted || !/^\$[^\s/?#]+$/.test(id)) return null;
    const grant = await this.authorize(w);
    if (!grant.visible.has(id) || !grant.agentVisible.has(id)) return null;
    const raw = await this.api.call(
      'v3/rooms/' + encodeURIComponent(w.room) + '/event/' + encodeURIComponent(id),
    );
    const e = events([raw], w.room)[0]!;
    const rel = e.content['m.relates_to'] as Record<string, unknown> | undefined;
    if (
      raw.room_id !== w.room ||
      e.event_id !== id ||
      e.type !== 'm.room.message' ||
      e.content.msgtype !== 'm.text' ||
      typeof e.content.body !== 'string' ||
      e.content.file ||
      e.content.url ||
      (rel && rel.rel_type !== 'm.thread') ||
      (rel?.event_id ?? null) !== w.thread ||
      e.sender !== w.sender
    )
      return null;
    const match = await this.db.transaction((tx) =>
      tx.query(
        `SELECT 1 FROM sense.client_event e JOIN sense.client_visibility v USING(org,room,id)
       WHERE org=$1 AND room=$2 AND id=$3 AND agent=$4 AND scope=$5 AND digest=$6 AND NOT eligible`,
        [w.org, w.room, id, w.agent, grant.clientScope, hash(canonical(e))],
      ),
    );
    return match.rows.length ? e.content.body : null;
  }
  private async encryptedSend(
    w: Work,
    txn: string,
    type: 'm.room.message' | 'm.reaction',
    content: Record<string, unknown>,
  ) {
    if (this.observer?.room !== w.room || !this.cfg.rooms[w.room]?.encrypted)
      throw Error('encrypted device required');
    return this.observer.device.send(w.room, txn, type, content, async () => {
      if (await permissionGate(this.db, w)) throw Error('permission denied');
      await this.authorize(w, type === 'm.reaction' ? 'reaction' : 'message');
      return Object.keys(this.checkpoint.rooms[w.room]!.facts!.members);
    });
  }
  async interaction(w: Work, action: Parameters<typeof interact>[3]) {
    const policy = this.cfg.rooms[w.room]?.client;
    if (!policy?.interactions?.includes(action.kind) || (await permissionGate(this.db, w)))
      throw Error('interaction disabled');
    const g = await this.authorize(w, action.kind === 'reaction' ? 'reaction' : 'message');
    const root = 'v3/rooms/' + encodeURIComponent(w.room) + '/';
    if (action.kind === 'typing')
      return this.api.call(root + 'typing/' + encodeURIComponent(w.agent), 'PUT', {
        typing: action.on,
        timeout: action.on ? 5000 : 0,
      });
    if (!g.visible.has(action.event) || !g.agentVisible.has(action.event)) throw Error('invisible event');
    if (action.kind === 'read')
      return this.api.call(root + 'receipt/m.read/' + encodeURIComponent(action.event), 'POST', {});
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(action.txn) || !action.emoji.trim() || action.emoji.length > 32)
      throw Error('invalid reaction');
    const reaction = {
      'm.relates_to': { rel_type: 'm.annotation', event_id: action.event, key: action.emoji },
    };
    if (g.encrypted) return this.encryptedSend(w, action.txn, 'm.reaction', reaction);
    return this.api.call(root + 'send/m.reaction/' + action.txn, 'PUT', reaction);
  }
  // Optional room signals never turn a successful reply into a retry.
  async signalWork(w: Work, phase: 'begin' | 'end') {
    const enabled = this.cfg.rooms[w.room]?.client?.interactions;
    const event = w.sources.at(-1)?.[0];
    if (!enabled?.length || !event) return;
    const signal = async (action: Parameters<typeof interact>[3]) => {
      if (enabled.includes(action.kind)) await this.interaction(w, action).catch(() => {});
    };
    if (phase === 'begin') await signal({ kind: 'read', event });
    await signal({ kind: 'typing', on: phase === 'begin' });
    if (phase === 'end')
      await signal({
        kind: 'reaction',
        event,
        emoji: '✅',
        txn: hash(canonical(['ack', w.org, w.id, w.agent])),
      });
  }
  mediaPorts(
    room = typeof this.activeRoom === 'string' ? this.activeRoom : '',
  ): Pick<Ports, 'media' | 'files'> {
    const flags = room && this.active(room) && this.cfg.rooms[room]?.client?.media;
    if (!this.pilot || !flags || !flags.length) return {};
    const encrypted = this.cfg.rooms[room]!.encrypted;
    const allowed = async (w: Work) => {
      if (w.room !== room || (await permissionGate(this.db, w))) return false;
      const g = await this.authorize(w);
      return permits(w, g) && g.allowedActions.includes('file');
    };
    return {
      ...(flags.includes('analyze')
        ? {
            media: {
              origin: this.api.origin,
              download: (path: string) => this.api.download(path),
              ...(encrypted
                ? {
                    decrypt: async (ref: string, bytes: Buffer) =>
                      (await import('./crypto.js')).decryptFile(
                        bytes,
                        await this.vault.file(this.api.account, ref),
                      ),
                  }
                : {}),
            },
          }
        : {}),
      ...(flags.includes('file')
        ? {
            files: (w: Work) => ({
              allowed: () => allowed(w),
              ...(encrypted
                ? {
                    device: {
                      encryptUpload: async (file) => {
                        if (!(await allowed(w))) throw Error('upload denied');
                        const sealed = (await import('./crypto.js')).encryptFile(file.bytes);
                        const result = await this.api.call(
                          'media/v3/upload',
                          'POST',
                          sealed.bytes,
                          true,
                          'application/octet-stream',
                        );
                        if (!nonempty(result.content_uri)) throw Error('missing upload reference');
                        const keyRef = await this.vault.saveFile(this.api.account, {
                          info: sealed.info,
                          name: file.name,
                          mime: file.mime,
                          size: file.bytes.length,
                          room,
                          request: w.request_id,
                          url: result.content_uri,
                        });
                        return { mxc: result.content_uri, keyRef };
                      },
                      sendEncrypted: async (upload, txn) => {
                        if (!upload.keyRef || !(await allowed(w))) throw Error('file revoked');
                        const file = await this.vault.file(this.api.account, upload.keyRef);
                        if (
                          file.room !== room ||
                          file.request !== w.request_id ||
                          file.url !== upload.mxc ||
                          !nonempty(file.name)
                        )
                          throw Error('invalid upload scope');
                        return this.sendContent(w, file.name, txn, {
                          msgtype: 'm.file',
                          filename: file.name,
                          file: { ...object(file.info), url: upload.mxc },
                          info: { size: file.size, mimetype: file.mime },
                        });
                      },
                    },
                  }
                : {}),
              upload: async (file) => {
                if (encrypted) throw Error('encrypted upload required');
                if (!(await allowed(w))) throw Error('upload denied');
                const r = await this.api.call('media/v3/upload', 'POST', file.bytes, true, file.mime);
                if (!nonempty(r.content_uri)) throw Error('missing upload reference');
                return { mxc: r.content_uri };
              },
              send: async (upload, txn, file) => {
                if (encrypted) throw Error('encrypted send required');
                if (!(await allowed(w))) throw Error('file revoked');
                return this.sendContent(w, file.name, txn, {
                  msgtype: 'm.file',
                  filename: file.name,
                  url: upload.mxc,
                  info: { size: file.bytes.length, mimetype: file.mime },
                });
              },
            }),
          }
        : {}),
    };
  }
  async sendText(target: Pick<Work, 'org' | 'room' | 'agent' | 'thread'>, body: string, txn: string) {
    return this.sendContent(target, body, txn, { msgtype: 'm.text' });
  }
  private async sendContent(
    target: { org: string; room: string; agent: string; thread: string | null },
    body: string,
    txn: string,
    content: Record<string, unknown>,
  ) {
    const { room, agent, thread } = target;
    if (
      !this.activeRoom ||
      !this.active(room) ||
      target.org !== this.cfg.org ||
      agent !== this.api.account.agent ||
      !this.readyFor(room) ||
      !this.checkpoint.rooms[room] ||
      !this.cfg.rooms[room]?.agents.includes(agent) ||
      (this.cfg.rooms[room]!.encrypted && this.observer?.room !== room) ||
      !body.trim() ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(txn) ||
      (thread !== null && !/^\$\S+$/.test(thread))
    )
      throw Error('invalid client send');
    const payload = {
      ...content,
      body,
      ...(thread ? { 'm.relates_to': { rel_type: 'm.thread', event_id: thread } } : {}),
    };
    const digest = hash(canonical(payload));
    const path = 'v3/rooms/' + encodeURIComponent(room);
    const previous = await this.db.transaction(async (tx) => {
      await this.check(tx);
      const {
        rows: [row],
      } = await tx.query<{ event_id: string | null }>(
        `INSERT INTO sense.client_delivery AS d(org,txn,agent,device,room,digest) VALUES($1,$2,$3,$4,$5,$6)
 ON CONFLICT(org,txn) DO UPDATE SET digest=d.digest WHERE d.agent=excluded.agent AND d.room=excluded.room AND d.device=excluded.device AND d.digest=excluded.digest RETURNING event_id`,
        [target.org, txn, agent, this.api.account.device, room, digest],
      );
      if (!row) throw Error('ambiguous transaction');
      return row.event_id;
    });
    if (previous) return previous;
    if (this.pilot) {
      const w = target as Work;
      if (await permissionGate(this.db, w)) throw Error('permission denied');
      await this.authorize(w);
    } else {
      const { state } = await this.api.call(path + '/state');
      if (
        !Array.isArray(state) ||
        state.some((e) => e.type === 'm.room.encryption') ||
        !state.some(
          (e) => e.type === 'm.room.member' && e.state_key === agent && e.content?.membership === 'join',
        )
      )
        throw Error('unsafe room state');
    }
    await this.db.transaction((tx) => this.check(tx));
    if (!this.readyFor(room)) throw Error('unavailable');
    const result = this.cfg.rooms[room]!.encrypted
      ? { event_id: await this.encryptedSend(target as Work, txn, 'm.room.message', payload) }
      : await this.api.call(path + '/send/m.room.message/' + txn, 'PUT', payload);
    if (!nonempty(result.event_id) || !/^\$\S+$/.test(result.event_id)) throw Error('missing receipt');
    await this.db.transaction(async (tx) => {
      await this.check(tx);
      const r = await tx.query(
        'UPDATE sense.client_delivery SET event_id=$3 WHERE org=$1 AND txn=$2 AND (event_id IS NULL OR event_id=$3) RETURNING txn',
        [target.org, txn, result.event_id],
      );
      if (!r.rows.length) throw Error('receipt conflict');
    });
    return result.event_id;
  }
}

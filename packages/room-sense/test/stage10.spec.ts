import { it, beforeAll, beforeEach, afterAll, expect } from 'vitest';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { simulation, room, agent, member, org } from '../simulation.js';
import { parseConfig, matrixMode, type Config } from '../src/config.js';
import {
  accounts,
  MatrixApi,
  MatrixFailure,
  AuthenticationRequired,
  type Json,
} from '../src/matrix-client/api.js';
import { ClientSession, LostOwner } from '../src/matrix-client/session.js';
import { claimAccounts, clientSettings, clientRuntime, supervise } from '../src/matrix-client/runner.js';
import type { Database } from '../src/db.js';
import { workerCycle } from '../src/worker.js';
let s: Awaited<ReturnType<typeof simulation>>, dir: string;
const device = 'BOT_1',
  origin = 'https://test.invalid',
  token = 'fake-device-key';
const cfg: Config = {
  org,
  registration: 'matrix-client',
  rooms: { [room]: { level: 'c1', encrypted: false, agents: [agent] } },
};
const target = { org, agent, room, thread: null };
const user = (id = agent) => ({ agent: id, device, passwordFile: join(dir, 'pass') });
const settings = () =>
  clientSettings(cfg, 'observe', (k) => {
    const data: Record<string, string> = {
      RS_MATRIX_ORIGIN: origin,
      RS_ACCOUNTS: JSON.stringify([user()]),
      RS_VAULT_DIR: join(dir, 'vault'),
      RS_KEYRING: JSON.stringify({ active: 'key', keys: { key: 'cd'.repeat(32) } }),
    };
    if (!data[k]) throw Error(k);
    return data[k]!;
  });
const ev = (id: string, text = id) => ({
  event_id: '$' + id,
  type: 'm.room.message',
  sender: member,
  origin_server_ts: Date.now(),
  content: { body: text, msgtype: 'm.text', 'm.mentions': { user_ids: [agent] } },
});
const batch = (next: string, events: unknown[] = [], extra: Json = {}) => ({
  next_batch: next,
  rooms: { join: { [room]: { timeline: { events, ...extra } } } },
});
const rows = async (sql: string) => (await s.pg.query(sql)).rows;
type Reply = Json | Response;
const queue: Reply[] = [];
let calls: { path: string; method: string; auth: string | null; body: Json }[] = [],
  wrong = false,
  pretendEncrypted = false,
  loseAck = false;
function transport(mxid = agent): typeof fetch {
  return async (url, opts) => {
    const path = String(url).split('/_matrix/client/')[1]!;
    const auth = new Headers(opts?.headers).get('authorization');
    const body: Json = JSON.parse(String(opts?.body ?? '{}'));
    calls.push({ path, method: opts?.method ?? '', auth, body });
    expect(opts?.redirect).toBe('error');
    if (path === 'versions') return Response.json({ versions: ['v1.11'] });
    if (path === 'v3/login') {
      expect(auth).toBeNull();
      if (opts?.method === 'GET') return Response.json({ flows: [{ type: 'm.login.password' }] });
      expect(body).toMatchObject({
        type: 'm.login.password',
        identifier: { user: mxid },
        password: 'test-secret',
        device_id: device,
      });
      return Response.json({ user_id: mxid, device_id: device, access_token: token });
    }
    expect(auth).toBe('Bearer ' + token);
    if (path === 'v3/account/whoami')
      return Response.json({ user_id: wrong ? '@other:x' : mxid, device_id: device });
    if (path.startsWith('v3/sync?') || path.includes('/messages?')) {
      const r = queue.shift();
      if (!r) throw Error('empty queue');
      return r instanceof Response ? r : Response.json(r);
    }
    if (path.endsWith('/state'))
      return Response.json([
        { type: 'm.room.member', state_key: mxid, content: { membership: 'join' } },
        ...(pretendEncrypted ? [{ type: 'm.room.encryption' }] : []),
      ]);
    if (path.includes('/send/')) {
      if (loseAck) {
        loseAck = false;
        throw Error('lost ack');
      }
      return Response.json({ event_id: '$receipt' });
    }
    throw Error('unexpected path');
  };
}
let abort: AbortController;
function session(test = false, db: Database = s.db, who = agent, conf = cfg, req = transport(who)) {
  return new ClientSession(
    db,
    conf,
    new MatrixApi(origin, user(who), abort.signal, req),
    settings().vault,
    test ? room : undefined,
  );
}
beforeAll(async () => {
  s = await simulation();
  dir = await mkdtemp(join(tmpdir(), 'sense10-'));
  await writeFile(join(dir, 'pass'), 'test-secret\n');
}, 45000);
afterAll(async () => {
  await s?.pg.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  abort = new AbortController();
  wrong = false;
  pretendEncrypted = false;
  loseAck = false;
  calls = [];
  queue.length = 0;
  await s.pg
    .exec(`TRUNCATE sense.client_session,sense.client_event,sense.client_visibility,sense.client_delivery,
sense.matrix_transaction,sense.quarantine,sense.event_route,sense.work,sense.sent_part,sense.room_event,sense.event_outbox,
sense.consume_receipt,sense.attention_log,sense.rollup,sense.room_fact,sense.tombstone`);
});
it('MC-01 starts the client health listener without AS secrets and exposes no transaction route', async () => {
  expect(matrixMode()).toBe('as');
  expect(matrixMode('client')).toBe('client');
  expect(() => matrixMode('unknown')).toThrow();
  const raw = JSON.stringify({ org, rooms: cfg.rooms });
  expect(parseConfig(raw, 'client')).toEqual(cfg);
  expect(() => parseConfig(raw)).toThrow();
  expect(() => clientSettings(cfg, 'production')).toThrow();
  expect(() => accounts('[]', cfg)).toThrow();
  const { server } = clientRuntime(s.db, cfg, settings(), abort.signal);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const a = server.address();
    if (!a || typeof a === 'string') throw Error('port');
    const base = 'http://127.0.0.1:' + a.port;
    expect((await fetch(base + '/healthz')).status).toBe(200);
    expect((await fetch(base + '/readyz')).status).toBe(503);
    expect((await fetch(base + '/_matrix/app/v1/transactions/1', { method: 'PUT' })).status).toBe(404);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
it('MC-02 keeps v12 and traditional rooms distinct and rejects malformed IDs', () => {
  const parse = (id: string) =>
    parseConfig(JSON.stringify({ org, rooms: { [id]: cfg.rooms[room] } }), 'client');
  for (const id of ['!' + 'A_-'.repeat(14) + 'x', '!abc:example.org', '!abc:192.168.1.1:8448'])
    expect(parse(id).rooms[id]).toBeTruthy();
  for (const id of ['#alias:x', '!abc', '!' + 'x'.repeat(42), '!bad/path:x', '!:x', '!a:x?bad'])
    expect(() => parse(id)).toThrow();
});
it('MC-03 MC-04 rejects unsafe origins, unsupported credentials and identity mismatches', async () => {
  expect(() => new MatrixApi('http://insecure', user(), abort.signal)).toThrow();
  const api = new MatrixApi(origin, user(), abort.signal, async (u) =>
    Response.json(String(u).endsWith('versions') ? { versions: ['v1.1'] } : { flows: [] }),
  );
  await expect(api.authenticate()).rejects.toThrow(AuthenticationRequired);
  wrong = true;
  await expect(session().open()).rejects.toThrow(AuthenticationRequired);
  expect(await rows('SELECT key_ref FROM sense.client_session')).toEqual([{ key_ref: null }]);
});
it('MC-05 restores sealed credentials and cursor without repeating password login', async () => {
  const c = session();
  await c.open();
  queue.push(batch('opaque&+value'), batch('second'));
  await c.poll();
  const restart = session();
  await restart.open();
  await restart.poll();
  expect(calls.filter((x) => x.path === 'v3/login' && x.method === 'POST')).toHaveLength(1);
  expect(calls.at(-1)?.path).toContain('since=opaque%26%2Bvalue');
  expect(calls.at(-1)?.path).toContain('timeout=30000');
  expect(JSON.stringify(await rows('SELECT * FROM sense.client_session'))).not.toContain(token);
  for (const name of await readdir(join(dir, 'vault')))
    expect(await readFile(join(dir, 'vault', name), 'utf8')).not.toMatch(/fake-device-key|opaque&/);
});
it('MC-05 suspends expired credentials instead of repeatedly logging in', async () => {
  queue.push(Response.json({ errcode: 'M_UNKNOWN_TOKEN' }, { status: 401 }));
  await supervise(session(), abort.signal);
  expect(await rows('SELECT status FROM sense.client_session')).toEqual([{ status: 'auth_required' }]);
  expect(calls.filter((x) => x.path.startsWith('v3/sync'))).toHaveLength(1);
});
it('MC-04 accepts an existing device token without requesting a password', async () => {
  const tokenFile = join(dir, 'device-token');
  await writeFile(tokenFile, token);
  const api = new MatrixApi(origin, { agent, device, tokenFile }, abort.signal, transport());
  expect(await api.authenticate()).toBe(token);
  expect(calls.map((c) => c.path)).toEqual(['versions', 'v3/account/whoami']);
});
it('MC-06 enforces one poll, honours server backoff and aborts cleanly', async () => {
  const c = session();
  await c.open();
  queue.push(Response.json({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 3400 }, { status: 429 }));
  const call = c.poll();
  await expect(c.poll()).rejects.toThrow('available');
  await expect(call).rejects.toMatchObject({ status: 429, wait: 3400 });
  abort.abort();
  await expect(c.poll()).rejects.toThrow();
});
it('MC-07 rolls back a failed checkpoint update together with events and outbox', async () => {
  let fail = false;
  const db: Database = {
    transaction: (fn) =>
      s.db.transaction((tx) =>
        fn({
          query(sql, args) {
            if (fail && sql.includes('SET sync_ref=')) throw Error('power loss');
            return tx.query(sql, args);
          },
        }),
      ),
  };
  const c = session(false, db);
  await c.open();
  const second = batch('two', [ev('fresh')]);
  queue.push(batch('one'), second, second);
  await c.poll();
  fail = true;
  await expect(c.poll()).rejects.toThrow('power loss');
  for (const t of ['room_event', 'client_visibility', 'event_outbox'])
    expect(await rows('SELECT * FROM sense.' + t)).toHaveLength(0);
  fail = false;
  await c.poll();
  expect(calls.at(-1)?.path).toContain('since=one');
  expect(await rows('SELECT * FROM sense.event_outbox')).toHaveLength(1);
});
it('MC-08 deduplicates dynamic metadata, isolates conflicts and refuses a forged room key', async () => {
  const c = session();
  await c.open();
  const m = ev('id');
  queue.push(
    batch('a'),
    batch('b', [{ ...m, unsigned: { age: 2 } }]),
    batch('c', [{ ...m, unsigned: { age: 94 } }]),
    batch('d', [{ ...m, content: { body: 'changed' } }]),
    batch('e', [{ ...m, room_id: '!other:x' }]),
  );
  for (let i = 0; i < 4; i++) await c.poll();
  expect(await rows('SELECT id,room FROM sense.room_event')).toEqual([{ id: '$id', room }]);
  expect(await rows('SELECT reason FROM sense.quarantine')).toEqual([{ reason: 'client_conflict' }]);
  await expect(c.poll()).rejects.toThrow('invalid room event');
});
it('MC-09 never executes baseline or observed events on later activation', async () => {
  const c = session();
  await c.open();
  const old = ev('old'),
    obs = ev('observed');
  queue.push(batch('1', [old]), batch('2', [obs]), batch('3', [old, obs, ev('active')]));
  await c.poll();
  await c.poll();
  expect(await rows('SELECT id FROM sense.room_event')).toEqual([{ id: '$observed' }]);
  await expect(c.sendText(target, 'hi', '1')).rejects.toThrow();
  const active = session(true);
  await active.open();
  await active.poll();
  expect(await s.receive([])).toHaveLength(1);
  expect(await rows('SELECT id FROM sense.event_route')).toEqual([{ id: '$active' }]);
});

it('MC-10 restores a two-page gap in order after restart without creating work', async () => {
  const c = session(true);
  await c.open();
  const anchor = ev('before');
  queue.push(
    batch('1', [anchor]),
    batch('2', [ev('tail')], { limited: true, prev_batch: 'back' }),
    { chunk: [ev('second')], end: 'older' },
    { chunk: [ev('first'), anchor] },
  );
  await c.poll();
  await c.poll();
  expect(c.ready).toBe(false);
  await c.poll();
  const restart = session(true);
  await restart.open();
  await restart.poll();
  expect(calls.at(-1)?.path).toContain('from=older');
  expect(restart.ready).toBe(true);
  expect(await rows('SELECT id FROM sense.room_event ORDER BY stream_order')).toEqual([
    { id: '$first' },
    { id: '$second' },
    { id: '$tail' },
  ]);
  expect(await s.receive([])).toHaveLength(0);
});
it('MC-10 freezes an unbridgeable gap and treats cursor reset as a silent baseline', async () => {
  const c = session(true);
  await c.open();
  queue.push(
    batch('a', [ev('old')]),
    batch('b', [ev('new')], { limited: true, prev_batch: 'p' }),
    { chunk: [] },
    Response.json({ errcode: 'M_UNKNOWN_POS' }, { status: 400 }),
    batch('reset', [ev('xx')]),
  );
  for (let i = 0; i < 5; i++) await c.poll();
  expect(c.ready).toBe(false);
  expect(calls.at(-1)?.path).not.toContain('since=');
  await expect(c.sendText(target, 'no', '1')).rejects.toThrow();
  expect(await rows('SELECT * FROM sense.room_event')).toHaveLength(0);
});
it('MC-11 retries the same transaction only with the bound user and refuses encryption', async () => {
  const c = session(true);
  await c.open();
  queue.push(batch('a'));
  await c.poll();
  loseAck = true;
  const t = { ...target, thread: '$root' };
  await expect(c.sendText(t, 'answer', 'tx')).rejects.toThrow('lost');
  expect(await c.sendText(t, 'answer', 'tx')).toBe('$receipt');
  expect(await c.sendText(t, 'answer', 'tx')).toBe('$receipt');
  await expect(c.sendText(t, 'changed', 'tx')).rejects.toThrow('ambiguous');
  await expect(c.sendText({ ...t, agent: '@wrong:x' }, 'answer', 'tx')).rejects.toThrow();
  pretendEncrypted = true;
  await expect(c.sendText(t, 'x', 'other')).rejects.toThrow('unsafe');
  const sent = calls.filter((x) => x.path.includes('/send/'));
  expect(sent).toHaveLength(2);
  expect(sent[0]).toEqual(sent[1]);
  expect(sent[0]?.path).not.toContain('user_id');
  expect(sent[0]?.body['m.relates_to']).toEqual({ rel_type: 'm.thread', event_id: '$root' });
});
it('MC-12 rejects a second lock holder and fences an obsolete owner', async () => {
  await expect(claimAccounts({ query: async () => ({ rows: [] }) }, cfg, settings())).rejects.toThrow(
    LostOwner,
  );
  const c = session(true);
  await c.open();
  queue.push(batch('a'));
  await c.poll();
  const next = session(true);
  await next.open();
  await expect(c.sendText(target, 'no', 'tx')).rejects.toThrow(LostOwner);
  expect(c.ready).toBe(false);
  await expect(c.poll()).rejects.toThrow(LostOwner);
  expect(calls.some((x) => x.path.includes('/send/'))).toBe(false);
});
it('MC-08 keeps one shared event with independent visibility across two accounts', async () => {
  const dev = '@dev:x';
  const conf = { ...cfg, rooms: { [room]: { ...cfg.rooms[room]!, agents: [agent, dev] } } };
  const event = ev('same');
  for (const id of [agent, dev]) {
    const c = session(false, s.db, id, conf);
    await c.open();
    queue.push(batch('a'), batch('b', [event]));
    await c.poll();
    await c.poll();
    if (id === agent) expect(await rows('SELECT agent FROM sense.attention_log')).toEqual([{ agent }]);
  }
  expect(await rows('SELECT agent FROM sense.attention_log')).toHaveLength(2);
  expect(await rows('SELECT id FROM sense.room_event')).toHaveLength(1);
  expect(await rows('SELECT agent FROM sense.client_visibility')).toHaveLength(2);
  expect(await s.receive([])).toHaveLength(0);
});
it('MC-10 blocks a room after leave or encryption even on a later plaintext batch', async () => {
  const c = session(true);
  await c.open();
  queue.push(
    batch('a'),
    batch('b', [{ ...ev('enc'), type: 'm.room.encryption', state_key: '' }, ev('unsafe')]),
    batch('c', [ev('ignored')]),
    { next_batch: 'd', rooms: { leave: { [room]: {} } } },
  );
  for (let i = 0; i < 4; i++) await c.poll();
  expect(c.ready).toBe(false);
  expect(await rows('SELECT id FROM sense.room_event')).toHaveLength(0);
  await expect(c.sendText(target, 'no', 'tx')).rejects.toThrow();
});
it('MC-12 rejects a sync response arriving after a new owner takes over', async () => {
  let release!: (r: Response) => void, started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const c = session(false, s.db, agent, cfg, async (url, opts) => {
    if (!String(url).includes('/sync?')) return transport()(url, opts);
    started();
    return new Promise<Response>((resolve) => {
      release = resolve;
    });
  });
  await c.open();
  const pending = c.poll();
  await waiting;
  await session().open();
  release(Response.json(batch('late', [ev('old-owner')])));
  await expect(pending).rejects.toThrow(LostOwner);
  expect(await rows('SELECT * FROM sense.client_visibility')).toHaveLength(0);
});
it('MC-11 sends once through the planner and worker despite duplicate sync and bus delivery', async () => {
  const c = session(true);
  await c.open();
  const message = ev('trigger');
  queue.push(batch('a'), batch('b', [message]), batch('c', [message]));
  for (let i = 0; i < 3; i++) await c.poll();
  s.visible.add('$trigger');
  expect(await s.receive([])).toHaveLength(1);
  const ports = { ...s.ports, send: c.sendText.bind(c) };
  await workerCycle(s.db, org, ports);
  expect(await rows('SELECT state FROM sense.work')).toEqual([{ state: 'sent' }]);
  expect(calls.filter((x) => x.path.includes('/send/'))).toHaveLength(1);
});

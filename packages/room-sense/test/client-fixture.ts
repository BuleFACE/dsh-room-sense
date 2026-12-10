import { beforeAll, afterAll, beforeEach, it, expect } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { simulation, agent, member, room, org, message } from '../simulation.js';
import { parseConfig, type Config, type Room } from '../src/config.js';
import { ClientSession } from '../src/matrix-client/session.js';
import { MatrixApi, type Json } from '../src/matrix-client/api.js';
import { clientSettings, pilotPorts } from '../src/matrix-client/runner.js';
import { loadWork } from '../src/planner.js';
import { workerCycle } from '../src/worker.js';
import { material } from '../src/material.js';
import { score } from '../src/attention.js';
let s: Awaited<ReturnType<typeof simulation>>,
  dir: string,
  seq = 0,
  live: unknown[] = [],
  calls: string[] = [],
  queue: Json[] = [],
  encryptAfterSend = false;
const other = '@third:x',
  dev = '@dev:x',
  bot = '@bot:x',
  origin = 'https://example.invalid';
const rows = async (sql: string) => (await s.pg.query(sql)).rows;
const account = (id = agent) => ({ agent: id, device: 'R1', tokenFile: join(dir, 'token') });
const cfg = (options: Partial<Omit<Room, 'client'>> & { client?: Room['client'] } = {}) =>
  parseConfig(
    JSON.stringify({
      org,
      rooms: {
        [room]: {
          level: 'c1',
          encrypted: false,
          agents: [agent],
          client: { members: [member], version: 1 },
          ...options,
        },
      },
    }),
    'client',
  );
const read = (k: string) =>
  (
    ({
      RS_ACTIVE_ROOMS: JSON.stringify([room]),
      RS_MATRIX_ORIGIN: origin,
      RS_VAULT_DIR: dir,
      RS_ACCOUNTS: JSON.stringify([account()]),
      RS_KEYRING: JSON.stringify({ active: 'k', keys: { k: 'ab'.repeat(32) } }),
    }) as Record<string, string>
  )[k]!;
const ev = (name: string, extra: Json = {}, text = name) => ({
  ...message('$' + name, text, extra),
  origin_server_ts: Date.now(),
});
const fact = (type: string, key: string, content: Json, id = type + key) => ({
  type,
  state_key: key,
  content,
  sender: member,
  event_id: '$' + id,
});
const membership = (id: string, m = 'join') => fact('m.room.member', id, { membership: m }, id + m);
const facts = () => [
  membership(agent),
  membership(member),
  fact('m.room.history_visibility', '', { history_visibility: 'joined' }),
  fact('m.room.power_levels', '', { events_default: 0 }),
];
const encryption = fact('m.room.encryption', '', { algorithm: 'm.megolm.v1.aes-sha2' });
const batch = (events: unknown[] = [], state: unknown[] = [], extra: Json = {}) => ({
  next_batch: String(++seq),
  rooms: { join: { [room]: { state: { events: state }, timeline: { events }, ...extra } } },
});
function request(id: string): typeof fetch {
  return async (url, init) => {
    const path = String(url)
      .split('/_matrix/')[1]!
      .replace(/^client\//, '');
    calls.push(path);
    if (path === 'versions') return Response.json({ versions: ['v1.11'] });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test');
    if (media.reply) {
      const response = await media.reply(path, init);
      if (response) return response;
    }
    if (path.endsWith('/whoami')) return Response.json({ user_id: id, device_id: 'R1' });
    if (path.startsWith('v3/sync?')) return Response.json(queue.shift());
    if (path.startsWith('v3/join/')) {
      expect(init?.method).toBe('POST');
      return Response.json({ room_id: room });
    }
    if (path.endsWith('/state'))
      return live.length ? Response.json(live) : new Response(null, { status: 503 });
    if (path.includes('/send/')) {
      if (encryptAfterSend) live.push(encryption);
      return Response.json({ event_id: '$out' + calls.length });
    }
    if (path.includes('/receipt/') || path.includes('/typing/')) return Response.json({});
    throw Error('unexpected request');
  };
}
async function open(conf: Config = cfg(), id = agent, pilot = true) {
  const api = new MatrixApi(origin, account(id), new AbortController().signal, request(id));
  const c = new ClientSession(
    s.db,
    conf,
    api,
    clientSettings(cfg(), 'observe', read).vault,
    conf.rooms[room]!.encrypted ? undefined : room,
    pilot,
  );
  await c.open();
  return c;
}
async function baseline(conf = cfg()) {
  const c = await open(conf);
  queue.push(batch([ev('old')], facts()));
  await c.poll();
  expect(c.ready).toBe(true);
  return c;
}
async function job(c: ClientSession, events: unknown[] = [ev('query')]) {
  queue.push(batch(events));
  await c.poll();
  const ids = await s.receive([]);
  expect(ids).toHaveLength(1);
  return loadWork(s.db, org, ids[0]!);
}
const ports = (c: ClientSession) => pilotPorts(c, room, s.ports.cipher, s.ports.platform);
beforeAll(async () => {
  s = await simulation();
  dir = await mkdtemp(join(tmpdir(), 'rs11-'));
  await writeFile(join(dir, 'token'), 'test');
}, 45000);
afterAll(async () => {
  await s?.pg.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  delete media.reply;
  calls = [];
  queue = [];
  live = facts();
  encryptAfterSend = false;
  s.respond('已验证');
  s.runs.clear();
  await s.pg.exec(
    `TRUNCATE sense.room_attachment,sense.file_delivery,sense.client_session,sense.client_visibility,sense.client_event,sense.client_room,sense.client_freeze,sense.client_delivery,sense.matrix_transaction,sense.room_event,sense.room_fact,sense.event_route,sense.attention_log,sense.work,sense.event_outbox,sense.consume_receipt,sense.room_control,sense.agent_run,sense.session_map,sense.sent_part,sense.outbound_delivery,sense.speak_lease,sense.speech,sense.task_meter,sense.rollup,sense.tombstone`,
  );
});

export {
  s,
  agent,
  member,
  room,
  org,
  other,
  dev,
  bot,
  cfg,
  read,
  ev,
  fact,
  membership,
  facts,
  encryption,
  batch,
  open,
  baseline,
  job,
  ports,
  rows,
  calls,
  live,
  queue,
};
export const media: {
  reply?: (path: string, init: RequestInit | undefined) => Promise<Response | undefined>;
} = {};
export function loseEncryption() {
  encryptAfterSend = true;
}

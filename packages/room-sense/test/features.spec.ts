import { PGlite } from '@electric-sql/pglite';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { schema, type Database } from '../src/db.js';
import { createInbox } from '../src/inbox.js';
import { adminServer } from '../src/admin.js';
import { context } from '../src/context.js';
import { scoreBatch, calibrate } from '../src/scoring.js';
import { inspectConfig } from '../src/inspect.js';
import { reserve } from '../src/governor.js';
import { createAppServiceServer } from '../../gateway/src/http.js';
const pg = new PGlite();
const db: Database = { transaction: (work) => pg.transaction((tx) => work(tx)) };
const org = 'demo',
  room = '!r:x',
  agent = '@a:x';
const cfg = {
  org,
  registration: 'obs',
  rooms: { [room]: { level: 'c2' as const, encrypted: true, agents: [agent, '@b:x'] } },
};
const inbox = createInbox(db, cfg);
const messages = [
  '【上线】决定：周三',
  '【上线】决定：周四',
  '[审批] 待办: 确认',
  ...Array(17).fill('ignored'),
  'secret',
];
const events = messages.map((body, i) => ({
  event_id: '$' + i,
  room_id: room,
  sender: '@u:x',
  type: 'm.room.message',
  content: { body, msgtype: 'm.text' },
}));
beforeAll(async () => {
  await pg.exec(schema);
  await inbox('seed', events, { events }, 'device');
}, 30000);
afterAll(() => pg.close());

it('readiness reflects database failure without exposing errors', async () => {
  let ready = false;
  const server = createAppServiceServer({
    host: '127.0.0.1',
    port: 0,
    hsToken: 'test',
    onTransaction: () => {},
    async ready() {
      if (!ready) throw Error('secret');
      return true;
    },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  try {
    const res = await fetch(base + '/readyz');
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('secret');
    expect((await fetch(base + '/healthz')).status).toBe(200);
    ready = true;
    expect((await fetch(base + '/readyz')).status).toBe(200);
  } finally {
    server.close();
  }
});

it('rolls up 20 messages while retaining decisions and open items', async () => {
  const s = { org, room, thread: null, allowed: events.map((x) => x.event_id) };
  const result = await context(db, s, '$20', agent, 2000);
  expect(result.digest.decisions.map((x) => x.event_id)).toEqual(['$1']);
  expect(result.digest.open.map((x) => x.event_id)).toEqual(['$2']);
  expect(result.recent).toEqual([]);
  await expect(context(db, { ...s, thread: 'other' }, '$20', agent, 2000)).rejects.toThrow();
});
it('maps out-of-order batches by event, agent and revision, preserving hard fallback', async () => {
  const input = events.slice(0, 5).flatMap((e) =>
    [agent, '@b:x'].map((agent) => ({
      org,
      room,
      id: e.event_id,
      agent,
      revision: 1,
      text: e.content.body,
    })),
  );
  const sizes: number[] = [];
  const result = await scoreBatch(db, input, async (batch) => {
    sizes.push(batch.length);
    return batch.map((x) => ({ key: x.key, score: x.agent === agent ? 0.8 : 0.1 })).reverse();
  });
  expect(sizes).toEqual([8, 2]);
  expect(result.updated).toBe(10);
  expect(
    (await pg.query("SELECT soft_score FROM sense.attention_log WHERE id='$2' AND agent='@b:x'")).rows[0],
  ).toMatchObject({ soft_score: 0.1 });
  expect(
    (
      await scoreBatch(db, input, async () => {
        throw Error();
      })
    ).fallback,
  ).toBe(10);
  expect(
    calibrate([
      { score: 0.7, expected: false },
      { score: 0.2, expected: true },
    ]),
  ).toMatchObject({ falsePositive: 1, falseNegative: 1 });
});

it('admin requires a separate token, scopes decisions and applies quotas without enabling replies', async () => {
  const token = 'x'.repeat(32),
    server = adminServer(db, cfg, token);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/admin/';
  const req = (path: string, method = 'GET', data?: unknown) =>
    fetch(base + path, {
      method,
      headers: { Authorization: 'Bearer ' + token },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  try {
    expect((await fetch(base + 'rooms')).status).toBe(401);
    expect((await req('rooms/other/config')).status).toBe(404);
    const route = 'rooms/' + encodeURIComponent(room) + '/config';
    expect((await req(route, 'PUT', { observing: false })).status).toBe(400);
    expect(await (await req(route, 'PUT', { threshold: 0.7, quota: 0 })).json()).toMatchObject({
      observing: true,
      quota: 0,
    });
    expect(
      await reserve(db, {
        org,
        room,
        agent,
        authorized: true,
        observing: false,
        proactive: true,
        score: 1,
        cancelled: false,
        typing: false,
        budgetAvailable: true,
      }),
    ).toEqual({ reason: 'quota' });
    const path = 'agents/' + encodeURIComponent(agent) + '/decisions?room=' + encodeURIComponent(room);
    const audit = await (await req(path)).text();
    expect(audit).not.toContain('secret');
    const source = String(JSON.parse(audit)[0].source);
    expect((await req('feedback?room=' + room, 'POST', { agent, source, expected: true })).status).toBe(200);
    expect(await (await req('quota?room=' + room)).json()).toMatchObject({ report: { total: 1 } });
    expect(((await (await req('rooms/' + room + '/digest')).json()) as unknown[]).length).toBe(2);
  } finally {
    server.close();
  }
});

it.each([
  ['yaml', 'x: 1', 'x: [secret'],
  ['json', '{"x":1}', '{"secret":}'],
  ['xml', '<x/>', '<x>secret</y>'],
  ['ini', '[section]\nx=1', '[section]\nsecret'],
] as const)('checks %s without leaking invalid input', (format, ok, bad) => {
  expect(inspectConfig(format, Buffer.from(ok))).toMatchObject({ valid: true, rules: 'not-evaluated' });
  const failure = inspectConfig(format, Buffer.from(bad));
  expect(failure.valid).toBe(false);
  expect(failure.line).toBeGreaterThan(0);
  expect(JSON.stringify(failure)).not.toContain('secret');
});
it('blocks entity declarations, YAML expansion and excessive size', () => {
  expect(inspectConfig('xml', Buffer.from('<!DOCTYPE x><x/>')).valid).toBe(false);
  expect(inspectConfig('yaml', Buffer.from('x: &a [x]\ny: *a')).valid).toBe(false);
  expect(inspectConfig('json', Buffer.alloc(1024 * 1024 + 1)).valid).toBe(false);
});

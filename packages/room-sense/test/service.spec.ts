import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import { schema, type Database } from '../src/db.js';
import { createInbox } from '../src/inbox.js';
import { context, decide } from '../src/context.js';
import { publishNext, replayDead } from '../src/outbox.js';
import { reserve, maySend, acknowledge, updateTask } from '../src/governor.js';
import { createAppServiceServer } from '../../gateway/src/http.js';

const engine = new PGlite();
const db: Database = { transaction: (work) => engine.transaction((tx) => work(tx)) };
const cfg = parseConfig(
  JSON.stringify({
    org: 'demo',
    registration: 'as',
    rooms: {
      '!r:x': { level: 'c2', encrypted: false, agents: ['@a:x', '@b:x'] },
    },
  }),
);
const inbox = createInbox(db, cfg);
const event = {
  event_id: '$1',
  room_id: '!r:x',
  sender: '@user:x',
  type: 'm.room.message',
  content: { body: '谁来验证一下 secret', 'm.relates_to': { 'm.in_reply_to': { event_id: '$0' } } },
};
const query = async (sql: string) => (await engine.query(sql)).rows;
beforeAll(async () => {
  await engine.exec(schema);
  await engine.exec(schema);
}, 30000);
afterAll(() => engine.close());
beforeEach(async () => {
  await engine.exec(
    'TRUNCATE sense.matrix_transaction,sense.event_outbox,sense.room_event,sense.attention_log,sense.tombstone,sense.room_fact,sense.rollup',
  );
});

it('rejects missing or unsafe classifications', () => {
  for (const level of [null, 'c1', '*'])
    expect(() =>
      parseConfig(
        JSON.stringify(cfg)
          .replace('"encrypted":false', '"encrypted":true')
          .replace('"c2"', JSON.stringify(level)),
      ),
    ).toThrow();
});
it('A-06/13 includes only current authorized decisions and bounds serialized context', async () => {
  const events = ['old', 'current', 'recent', 'question', 'hidden'].map((id) => ({
    ...event,
    event_id: id,
    content: { msgtype: 'm.text', body: id === 'recent' ? '长'.repeat(300) : id },
  }));
  const scope = {
    org: 'demo',
    room: '!r:x',
    thread: null,
    allowed: ['old', 'current', 'recent', 'question'],
  };
  await inbox('context', events, { events });
  await decide(db, scope, 'plan', 'old');
  await decide(db, scope, 'plan', 'current');
  await decide(db, scope, 'plan', 'old');
  const packet = await context(db, scope, 'question', '@a:x', 400, true);
  expect(packet.digest).toEqual({
    degraded: true,
    decisions: [{ event_id: 'current', text: 'current' }],
    open: [],
  });
  expect(packet.recent).toEqual([]);
  expect(packet.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThanOrEqual(400);
  await expect(context(db, scope, 'hidden', '@a:x', 400)).rejects.toThrow();
  const redaction = { ...event, event_id: '$del', type: 'm.room.redaction', content: { redacts: 'current' } };
  await inbox('remove', [redaction], { events: [redaction] });
  expect((await context(db, scope, 'question', '@a:x', 400)).digest.decisions).toEqual([]);
});
it('A-03/47 lease fencing, pre-claim and receipt-driven task transitions', async () => {
  const intent = {
    org: 'demo',
    room: '!r:x',
    agent: '@a:x',
    proactive: true,
    authorized: true,
    observing: false,
    score: 0.8,
    typing: false,
    budgetAvailable: true,
    cancelled: false,
    claim: { id: 't', title: '验证', refs: ['$q'] },
  };
  expect(await reserve(db, { ...intent, typing: true })).toEqual({ reason: 'typing_block' });
  const lease = await reserve(db, intent);
  if (!('version' in lease)) throw Error('expected lease');
  expect(await reserve(db, { ...intent, agent: '@b:x' })).toEqual({ reason: 'lease_denied' });
  expect(await query('SELECT status FROM sense.task_card')).toEqual([{ status: 'pending' }]);
  expect(await maySend(db, { ...intent, cancelled: true }, lease.version)).toBe(false);
  expect(await maySend(db, intent, lease.version)).toBe(true);
  await acknowledge(db, intent, lease.version, '$receipt');
  expect(await maySend(db, intent, lease.version)).toBe(false);
  expect(await reserve(db, intent)).toEqual({ reason: 'cooldown' });
  expect(await updateTask(db, intent, 't', 'progress', '$progress')).toBe('running');
  expect(await updateTask(db, intent, 't', 'close', '$evidence')).toBe('closed');
  await expect(updateTask(db, intent, 't', 'cancel', 'late')).rejects.toThrow();
});

it('A-30 commits receipt, timeline and outbox together before acknowledgement', async () => {
  const server = createAppServiceServer({
    host: '127.0.0.1',
    port: 0,
    hsToken: 'test',
    onTransaction: inbox,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address() as { port: number };
  const put = (body: unknown) =>
    fetch('http://127.0.0.1:' + address.port + '/_matrix/app/v1/transactions/t', {
      method: 'PUT',
      headers: { Authorization: 'Bearer test' },
      body: JSON.stringify(body),
    });
  try {
    await engine.exec('ALTER TABLE sense.event_outbox ADD CONSTRAINT simulate_failure CHECK (false)');
    try {
      expect((await put({ events: [event] })).status).toBe(503);
    } finally {
      await engine.exec('ALTER TABLE sense.event_outbox DROP CONSTRAINT simulate_failure');
    }
    expect(await query('SELECT * FROM sense.matrix_transaction')).toHaveLength(0);
    expect(await query('SELECT * FROM sense.room_event')).toHaveLength(0);
    expect((await put({ events: [event] })).status).toBe(200);
    expect(await query('SELECT reply_to,thread_root FROM sense.room_event')).toEqual([
      { reply_to: '$0', thread_root: null },
    ]);
    expect((await put({ events: [Object.fromEntries(Object.entries(event).reverse())] })).status).toBe(200);
    expect((await put({ events: [] })).status).toBe(409);
    expect(await query('SELECT * FROM sense.event_outbox')).toHaveLength(1);
    expect(await query("SELECT * FROM sense.attention_log WHERE reason='claim_candidate'")).toHaveLength(2);
  } finally {
    server.close();
  }
});
it('A-31 only publishes references, retries with stable IDs and replays dead letters', async () => {
  await inbox('publish', [event], { events: [event] });
  const publish = vi.fn().mockRejectedValueOnce(Error()).mockResolvedValue(undefined);
  const pub = { publish, close: async () => {} };
  await publishNext(db, pub);
  expect(await query('SELECT attempts FROM sense.event_outbox')).toEqual([{ attempts: 1 }]);
  const [subject, body, opts] = publish.mock.calls[0]!;
  expect(subject).toMatch(/^dsh\.org\.demo\.room\.[a-f0-9]{16}\.c2\.event$/);
  expect(body.toString()).not.toContain('secret');
  await engine.exec('UPDATE sense.event_outbox SET dead=true');
  expect(await publishNext(db, pub)).toBe(false);
  await replayDead(db, opts.msgId);
  await publishNext(db, pub);
  expect(publish.mock.calls[1]).toEqual(publish.mock.calls[0]);
  expect(await publishNext(db, pub)).toBe(false);
});
it('A-33 merges encrypted and decrypted in either order and enforces tombstones', async () => {
  for (const reverse of [false, true]) {
    const plain = { ...event, event_id: '$' + reverse };
    const cipher = { ...plain, type: 'm.room.encrypted', content: {} };
    for (const e of reverse ? [plain, cipher] : [cipher, plain]) {
      await inbox(e.type + reverse, [e], { events: [e] }, e === plain ? 'device' : 'as');
    }
  }
  expect(await query('SELECT * FROM sense.room_event WHERE decrypted')).toHaveLength(2);
  const events = [
    { ...event, type: 'm.room.redaction', event_id: '$r', content: { redacts: '$true' } },
    { ...event, type: 'm.room.redaction', event_id: '$r2', content: { redacts: '$late' } },
    { ...event, event_id: '$true' },
    { ...event, event_id: '$late' },
  ];
  await inbox('redact', events, { events });
  expect(await query("SELECT content,removed FROM sense.room_event WHERE id IN ('$late','$true')")).toEqual([
    { removed: true, content: null },
  ]);
});
it('isolates unauthorized events and filters robot echoes and non-targets', async () => {
  const events = [
    { ...event, room_id: '!other:x', event_id: '$bad' },
    { ...event, event_id: '$bot', sender: '@b:x' },
    { ...event, event_id: '$target', content: { body: 'hi', 'm.mentions': { user_ids: ['@b:x'] } } },
  ];
  await inbox('target', events, { events });
  expect(await query("SELECT * FROM sense.room_event WHERE id='$bad'")).toHaveLength(0);
  expect(
    await query("SELECT agent,reason FROM sense.attention_log WHERE id IN ('$bot','$target') ORDER BY agent"),
  ).toEqual([
    { agent: '@a:x', reason: 'other_target' },
    { agent: '@b:x', reason: 'mention' },
  ]);
});

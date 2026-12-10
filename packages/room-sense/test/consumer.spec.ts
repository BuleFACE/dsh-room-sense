import { PGlite } from '@electric-sql/pglite';
import { it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { schema, type Database } from '../src/db.js';
import { createInbox } from '../src/inbox.js';
import { createRouter, handleDelivery, subjects, consumeEvents, type Reference } from '../src/consumer.js';
import { AckPolicy, nanos, type NatsConnection } from 'nats';
import { publishNext } from '../src/outbox.js';
import { triggerKey } from '../src/runtime.js';

const pg = new PGlite();
const db: Database = { transaction: (work) => pg.transaction((tx) => work(tx)) };
const org = 'demo',
  room = '!r:x',
  agent = '@a:x',
  other = '@b:x';
const cfg = {
  org,
  registration: 'as',
  rooms: {
    [room]: { level: 'c1' as const, encrypted: false, agents: [agent, other] },
    '!second:x': { level: 'c2' as const, encrypted: false, agents: [other] },
  },
};
const inbox = createInbox(db, cfg);
const route = createRouter(db, cfg);
const event = {
  room_id: room,
  event_id: '$q',
  sender: '@member:x',
  type: 'm.room.message',
  content: {
    msgtype: 'm.text',
    body: '请帮忙',
    'm.mentions': { user_ids: [agent] },
    'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
  },
};
async function enqueue(e: typeof event = event) {
  await inbox(e.event_id, [e], { events: [e] });
  const messages: Reference[] = [];
  await publishNext(
    db,
    {
      async publish(subject, data, { msgId }) {
        messages.push({ subject, data, msgId });
      },
      async close() {},
    },
    org,
  );
  return messages[0]!;
}
const rows = async () =>
  (
    await pg.query<{ decision: string }>(
      'SELECT agent,decision,trigger_key FROM sense.event_route ORDER BY agent',
    )
  ).rows;
beforeAll(async () => {
  await pg.exec(schema);
  await pg.exec(schema);
}, 30000);
beforeEach(async () => {
  await pg.exec(
    'TRUNCATE sense.consume_receipt,sense.event_route,sense.matrix_transaction,sense.room_event,sense.tombstone,sense.attention_log,sense.event_outbox,sense.quarantine',
  );
});
afterAll(() => pg.close());

it('A-31 redelivery after commit or process restart cannot repeat a routing decision', async () => {
  const message = await enqueue();
  const ack = vi.fn(),
    retry = vi.fn();
  await handleDelivery(route, { ...message, ack, retry });
  expect(ack).toHaveBeenCalledOnce();
  expect(await createRouter(db, cfg)(message)).toBe('duplicate');
  expect(await rows()).toEqual([
    {
      agent,
      decision: 'explicit',
      trigger_key: triggerKey({ org, room, agent, thread: '$thread', sources: [['$q', 1]] }),
    },
    { agent: other, decision: 'silent', trigger_key: expect.any(String) },
  ]);
});
it('A-31 rolls back the receipt and retries if routing fails before commit', async () => {
  const message = await enqueue();
  const ack = vi.fn(),
    retry = vi.fn();
  await pg.exec('ALTER TABLE sense.event_route ADD CONSTRAINT crash CHECK(false)');
  try {
    expect(await handleDelivery(route, { ...message, ack, retry })).toBe(false);
  } finally {
    await pg.exec('ALTER TABLE sense.event_route DROP CONSTRAINT crash');
  }
  expect(ack).not.toHaveBeenCalled();
  expect(retry).toHaveBeenCalledOnce();
  expect((await pg.query('SELECT * FROM sense.consume_receipt')).rows).toEqual([]);
  expect(await route(message)).toBe('observed');
});
it('A-27 rejects cross-subject replay, corrupt bodies and forged priority flags', async () => {
  const m = await enqueue();
  const forged = { ...JSON.parse(Buffer.from(m.data).toString()), priority: 'immediate' };
  expect(await route({ ...m, subject: [...subjects(cfg).keys()][1]! })).toBe('isolated');
  expect(await route({ ...m, data: Buffer.from('bad') })).toBe('isolated');
  expect(await route({ ...m, data: Buffer.from(JSON.stringify(forged)) })).toBe('isolated');
  expect(await rows()).toHaveLength(0);
  expect((await pg.query('SELECT * FROM sense.quarantine')).rows).toHaveLength(3);
  expect(await route(m)).toBe('observed');
});
it('does not refresh the event deadline on a delayed delivery', async () => {
  const m = await enqueue();
  await pg.exec("UPDATE sense.event_outbox SET created_at=now()-interval '1 hour'");
  await route(m);
  expect((await rows())[0]).toMatchObject({ decision: 'expired' });
});
it.each([true, false])(
  'A-32 redaction before or after routing invalidates the original: %s',
  async (before) => {
    const m = await enqueue();
    if (!before) await route(m);
    const redaction = { ...event, event_id: '$del', type: 'm.room.redaction', content: { redacts: '$q' } };
    await inbox('delete', [redaction], { events: [redaction] });
    expect(await route(m)).toBe(before ? 'withdrawn' : 'duplicate');
    expect((await rows()).every((r) => r.decision === 'withdrawn')).toBe(true);
  },
);
it('same-author edits invalidate candidates without treating them as fresh triggers', async () => {
  const m = await enqueue();
  await route(m);
  const edit = {
    ...event,
    event_id: '$edit',
    content: { ...event.content, 'm.relates_to': { rel_type: 'm.replace', event_id: event.event_id } },
  };
  await route(await enqueue(edit));
  expect((await rows()).map((r) => r.decision)).toEqual(['superseded', 'superseded']);
});
it('filters bot echoes across rooms', async () => {
  expect(await route(await enqueue({ ...event, room_id: '!second:x', sender: agent }))).toBe('echo');
  expect(await rows()).toEqual([]);
});
it('binds a named pull consumer and acknowledges routed messages', async () => {
  const m = await enqueue();
  const stop = new AbortController();
  const ack = vi.fn(() => stop.abort());
  const config = {
    durable_name: 'demo',
    ack_policy: AckPolicy.Explicit,
    ack_wait: nanos(30000),
    max_deliver: 5,
    filter_subjects: [...subjects(cfg).keys()],
  };
  const next = vi.fn(async () => ({ ...m, headers: { get: () => m.msgId }, ack }));
  const get = vi.fn(async () => ({ info: async () => ({ config }), next }));
  const nc = {
    isClosed: () => false,
    jetstream: () => ({ consumers: { get } }),
  } as unknown as NatsConnection;
  const timeout = setTimeout(() => stop.abort(), 2000);
  try {
    await consumeEvents(nc, db, cfg, 'demo', stop.signal);
  } finally {
    clearTimeout(timeout);
  }
  expect(get).toHaveBeenCalledWith('ORG_EVENTS', 'demo');
  expect(ack).toHaveBeenCalledOnce();
  expect(await rows()).toHaveLength(2);
});

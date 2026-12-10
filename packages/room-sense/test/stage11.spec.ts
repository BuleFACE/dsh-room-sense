import { it, expect } from 'vitest';
import { clientSettings } from '../src/matrix-client/runner.js';
import { workerCycle } from '../src/worker.js';
import { material } from '../src/material.js';
import { score } from '../src/attention.js';
import {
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
  loseEncryption,
} from './client-fixture.js';
it('MC-13 records only minimal unknown room metadata and never ingests its timeline', async () => {
  const c = await open();
  queue.push({
    next_batch: 'a',
    rooms: { join: { '!unknown:x': { timeline: { events: [ev('secret')] } } } },
  });
  await c.poll();
  expect(await rows('SELECT room,status FROM sense.client_room')).toEqual([
    { room: '!unknown:x', status: 'joined' },
  ]);
  expect(await rows('SELECT * FROM sense.client_event')).toEqual([]);
  expect(JSON.stringify(await rows('SELECT * FROM sense.client_room'))).not.toContain('secret');
  expect(c.ready).toBe(false);
});
it('MC-14 accepts only an approved inviter, target and room', async () => {
  const c = await open(cfg({ client: { members: [member], version: 1, inviter: member } }));
  for (const [id, sender, target] of [
    [room, other, agent],
    [room, member, other],
    ['!other:x', member, agent],
    [room, member, agent],
  ] as const) {
    queue.push({
      next_batch: batch().next_batch,
      rooms: {
        invite: { [id]: { invite_state: { events: [{ ...membership(target, 'invite'), sender }] } } },
      },
    });
    await c.poll();
  }
  expect(calls.filter((p) => p.includes('/join/'))).toEqual(['v3/join/' + encodeURIComponent(room)]);
});
it('MC-14 rejects missing approval and an excessive pilot scope', () => {
  expect(clientSettings(cfg(), 'pilot', read).active).toBe(room);
  expect(() => clientSettings(cfg({ client: undefined }), 'pilot', read)).toThrow();
  expect(() =>
    clientSettings(cfg(), 'pilot', (k) => (k === 'RS_ACTIVE_ROOMS' ? '["!other:x"]' : read(k))),
  ).toThrow();
  expect(() => cfg({ client: { members: [member], version: 1, inviter: other } })).toThrow();
  expect(() => clientSettings(cfg(), 'production', read)).toThrow();
});
it.each([
  membership(member, 'leave'),
  membership(agent, 'ban'),
  fact('m.room.power_levels', '', { events_default: 99 }, 'new'),
  encryption,
])('MC-15 freezes changes before processing the same batch %j', async (event) => {
  const c = await baseline();
  queue.push(batch([ev('pending'), event]));
  await c.poll();
  expect(c.ready).toBe(false);
  expect(await rows('SELECT * FROM sense.room_event')).toHaveLength(0);
});
it('MC-15 freezes a discontinuous membership interval', async () => {
  const c = await baseline();
  queue.push(batch([], [], { timeline: { limited: true, events: [ev('tail')], prev_batch: 'p' } }));
  await c.poll();
  expect(c.ready).toBe(false);
  expect(await rows('SELECT * FROM sense.room_event')).toHaveLength(0);
});
it('MC-16 grants only jointly visible live events and binds the requester', async () => {
  const c = await baseline(),
    w = await job(c);
  const g = await c.authorize(w);
  expect([...g.visible]).toEqual(['$query']);
  await expect(c.authorize({ ...w, sender: other })).rejects.toThrow();
  await s.pg.exec('DELETE FROM sense.client_visibility');
  await expect(c.authorize(w)).rejects.toThrow();
});
it('MC-17 rechecks encryption after platform baseline and before model submission', async () => {
  const c = await baseline();
  await job(c);
  const p = ports(c);
  p.platform = {
    ...p.platform,
    baseline: async () => {
      live.push(encryption);
      return 'start';
    },
  };
  await workerCycle(s.db, org, p);
  expect(s.runs.size).toBe(0);
  expect(c.ready).toBe(false);
  expect(await rows('SELECT reason FROM sense.client_freeze')).toEqual([{ reason: 'encrypted' }]);
  expect(p.files).toBeUndefined();
  expect(p.media).toBeUndefined();
});
it('MC-17 stops further segments and persists encryption across restart', async () => {
  const c = await baseline();
  await job(c);
  s.respond('a'.repeat(5100));
  loseEncryption();
  await workerCycle(s.db, org, ports(c));
  expect(calls.filter((p) => p.includes('/send/'))).toHaveLength(1);
  const restart = await open();
  queue.push(batch([ev('later')]));
  await restart.poll();
  expect(restart.ready).toBe(false);
});
it('MC-18 freezes a third member until a reviewed policy version establishes a new baseline', async () => {
  const conf = cfg({ directMember: member }),
    c = await baseline(conf);
  queue.push(batch([membership(other), membership(other, 'leave'), ev('unsafe')]));
  await c.poll();
  expect(c.ready).toBe(false);
  const restart = await open(conf);
  queue.push(batch([], facts()));
  await restart.poll();
  expect(restart.ready).toBe(false);
  const reviewed = await open(cfg({ directMember: member, client: { members: [member], version: 2 } }));
  queue.push(batch([ev('again')], facts()));
  await reviewed.poll();
  expect(reviewed.ready).toBe(true);
  expect(await rows('SELECT id FROM sense.room_event')).toEqual([]);
});
it('MC-19 ignores a nickname, quotation fallback, partial MXID and managed echo', async () => {
  const r = cfg().rooms[room]!,
    robots = new Set([agent]);
  for (const body of ['ops', '@ops:xx', '> @ops:x\n\nhello'])
    expect(score(r, robots, member, { body }, true)[0]?.reason).not.toBe('mention');
  expect(score(r, robots, agent, { 'm.mentions': { user_ids: [agent] } }, true)).toEqual([]);
  expect(score(r, robots, member, { body: '@ops:x 请回答' }, true)[0]?.reason).toBe('mention');
});
it('MC-20 adds the verified root once and strips untrusted reply fallback through delivery', async () => {
  const c = await baseline();
  const root = ev('root', { 'm.mentions': { user_ids: [] } }, 'root text');
  queue.push(batch([root]));
  await c.poll();
  const w = await job(c, [
    ev(
      'child',
      { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root', 'm.in_reply_to': { event_id: '$root' } } },
      '> forged secret\n\nreal question',
    ),
  ]);
  const packet = await material(s.db, w, () => c.authorize(w));
  expect(JSON.parse(packet.prompt).quotes).toEqual([{ event_id: '$root', text: 'root text' }]);
  expect(packet.prompt).not.toContain('forged secret');
  await workerCycle(s.db, org, ports(c));
  expect(await rows('SELECT state FROM sense.work')).toEqual([{ state: 'sent' }]);
  expect(calls.filter((p) => p.includes('/send/'))).toHaveLength(1);
});
it('MC-20 rejects a missing root or invisible quoted message', async () => {
  const c = await baseline(),
    w = await job(c, [ev('bad', { 'm.relates_to': { 'm.in_reply_to': { event_id: '$old' } } })]);
  await expect(c.authorize(w)).rejects.toThrow();
  await expect(c.authorize({ ...w, thread: '$other' })).rejects.toThrow();
});
it('MC-21 updates and clears typing and scopes read and reaction to a visible event', async () => {
  const c = await baseline(
    cfg({ client: { members: [member], version: 1, interactions: ['read', 'reaction'] } }),
  );
  for (const users of [[member], []]) {
    queue.push(
      batch([], [], { ephemeral: { events: [{ type: 'm.typing', content: { user_ids: users } }] } }),
    );
    await c.poll();
    expect(await rows('SELECT typing_until IS NOT NULL AS busy FROM sense.room_control')).toEqual([
      { busy: !!users.length },
    ]);
  }
  const w = await job(c);
  await c.interaction(w, { kind: 'read', event: '$query' });
  await c.interaction(w, { kind: 'reaction', event: '$query', emoji: '👍', txn: 'ack' });
  await expect(c.interaction(w, { kind: 'typing', on: true })).rejects.toThrow();
  await expect(c.interaction(w, { kind: 'read', event: '$old' })).rejects.toThrow();
  await expect(c.interaction({ ...w, agent: other }, { kind: 'read', event: '$query' })).rejects.toThrow();
  expect(calls.filter((p) => p.includes('/receipt/') || p.includes('/send/m.reaction/'))).toHaveLength(2);
});
it('MC-21 emits only approved interactions during a complete reply', async () => {
  const c = await baseline(
    cfg({ client: { members: [member], version: 1, interactions: ['read', 'typing', 'reaction'] } }),
  );
  await job(c);
  await workerCycle(s.db, org, ports(c));
  expect(calls.filter((p) => p.includes('/typing/'))).toHaveLength(2);
  expect(calls.filter((p) => p.includes('/receipt/'))).toHaveLength(1);
  expect(calls.filter((p) => p.includes('/send/m.reaction/'))).toHaveLength(1);
  expect(calls.filter((p) => p.includes('/send/m.room.message/'))).toHaveLength(1);
});
it('MC-22 deduplicates three accounts and prevents a late second proactive winner', async () => {
  s.config.rooms[room]!.agents.push(bot);
  const conf = cfg({ agents: [agent, dev, bot], client: undefined });
  const event = ev('one', { 'm.mentions': { user_ids: [] } }, '谁来帮忙');
  for (const [i, id] of [agent, dev, bot].entries()) {
    const c = await open(conf, id, false);
    queue.push(batch(), batch([event]));
    await c.poll();
    await c.poll();
    expect(await rows('SELECT agent FROM sense.attention_log')).toHaveLength(i + 1);
    expect(await s.receive([])).toHaveLength(i === 0 ? 1 : 0);
  }
  expect(await rows('SELECT id FROM sense.room_event')).toHaveLength(1);
  expect(await rows('SELECT agent FROM sense.client_visibility')).toHaveLength(3);
  expect(await rows('SELECT id FROM sense.work')).toHaveLength(1);
  expect(await rows("SELECT agent FROM sense.event_route WHERE decision='competing_target'")).toHaveLength(2);
});
it('MC-17 refuses to submit or send on unavailable state', async () => {
  const c = await baseline(),
    w = await job(c);
  live.length = 0;
  await expect(c.sendText(w, 'no', 'test')).rejects.toThrow();
  await workerCycle(s.db, org, ports(c));
  expect(calls.some((p) => p.includes('/send/'))).toBe(false);
  expect(s.runs.size).toBe(0);
});
it('MC-20 refuses cross-thread references to otherwise visible messages', async () => {
  const c = await baseline(),
    quiet = { 'm.mentions': { user_ids: [] } };
  queue.push(
    batch([
      ev('root', quiet),
      ev('other', quiet),
      ev('off', { ...quiet, 'm.relates_to': { rel_type: 'm.thread', event_id: '$other' } }),
    ]),
  );
  await c.poll();
  const w = await job(c, [
    ev('badref', {
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root', 'm.in_reply_to': { event_id: '$off' } },
    }),
  ]);
  await expect(c.authorize(w)).rejects.toThrow('source');
});

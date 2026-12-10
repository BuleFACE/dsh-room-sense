import { beforeAll, afterAll, beforeEach, it, expect } from 'vitest';
import { simulation, org, room, agent, message } from '../simulation.js';
import { workNext, workerCycle } from '../src/worker.js';
import { resumeReview } from '../src/controls.js';
import { loadWork } from '../src/planner.js';
import { expire } from '../src/secure.js';
import { backupKeys, restoreKeys, nextKey, keyring, rotateStaging, maintainSnapshot } from '../src/keys.js';
import { deviceVault } from '../src/secure.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, unlink, rmdir, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { retain } from '../src/retention.js';
import { mode, livePorts, serveWorker } from '../src/service.js';
import type { Database } from '../src/db.js';
let s: Awaited<ReturnType<typeof simulation>>;
beforeAll(async () => {
  s = await simulation();
}, 45000);
afterAll(() => s.pg.close());
beforeEach(async () => {
  await s.pg
    .exec(`TRUNCATE sense.event_route,sense.work,sense.agent_run,sense.outbound_delivery,sense.sent_part,
 sense.session_map,sense.speech,sense.speak_lease,sense.task_card,sense.room_attachment,sense.room_event,
 sense.tombstone,sense.event_outbox,sense.matrix_transaction,sense.consume_receipt,sense.attention_log,
 sense.rollup,sense.room_fact,sense.file_delivery,sense.room_control,sense.room_usage,sense.operation_log,sense.task_meter`);
  s.sent.clear();
  s.media.clear();
  s.visible.clear();
  s.runs.clear();
  s.respond('完成');
});
const step = () => workNext(s.db, org, s.ports);
const rows = async (sql: string) => (await s.pg.query<Record<string, unknown>>(sql)).rows;
const silent = { 'm.mentions': { user_ids: [] } };
it('A-14 governor unavailable refuses delivery until the same job can acquire its lease', async () => {
  await s.receive([message('$g', '测试')]);
  await step();
  const unavailable: Database = {
    transaction: (fn) =>
      s.db.transaction((tx) =>
        fn({
          query(sql, args) {
            if (sql.includes('LOCK TABLE sense.speak_lease')) throw Error('offline');
            return tx.query(sql, args);
          },
        }),
      ),
  };
  await workNext(unavailable, org, s.ports);
  expect(s.sent.size).toBe(0);
  expect(await rows('SELECT attempts FROM sense.work')).toEqual([{ attempts: 1 }]);
  await s.pg.exec('UPDATE sense.work SET due=now()');
  await s.drain();
  expect(s.sent.size).toBe(1);
});
const original = () => ({ active: 'k1', keys: { k1: randomBytes(32).toString('hex') } });
it('backs up and restores independently wrapped keys, rotating in-flight data transactionally', async () => {
  const old = original(),
    wrap = randomBytes(32),
    backup = backupKeys(old, org, wrap);
  expect(backup).not.toContain(old.keys.k1);
  expect(() => restoreKeys(backup, 'other', wrap)).toThrow();
  expect(() => restoreKeys(backup, org, randomBytes(32))).toThrow();
  const next = nextKey(restoreKeys(backup, org, wrap), 'k2');
  await s.receive([message('$q', '问题')]);
  await workNext(s.db, org, { ...s.ports, cipher: keyring(old) });
  await expect(rotateStaging(s.db, org, original())).rejects.toThrow();
  expect(await rotateStaging(s.db, org, next)).toBe(1);
  expect(await rotateStaging(s.db, org, next)).toBe(0);
  await workNext(s.db, org, { ...s.ports, cipher: keyring({ active: 'k2', keys: { k2: next.keys.k2! } }) });
  expect(s.sent.size).toBe(1);
});
it('retains referenced snapshots, rotates old snapshots and retires authenticated orphans', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rs-snapshot-')),
    d = { agent, device: 'D' };
  const old = original(),
    next = nextKey(old, 'k2');
  const store = deviceVault(root, org, keyring(old), async () => ({
    trusted: true,
    events: [],
    checkpoint: 'S',
  }));
  const ref = await store.saveToken(d, 'secret');
  try {
    expect(await maintainSnapshot(s.db, root, org, d, 'token', ref, next)).toBe('rotated');
    await utimes(join(root, ref), new Date(0), new Date(0));
    await s.pg.query(
      'INSERT INTO sense.device_identity(org,agent,device,shard,key_ref) VALUES($1,$2,$3,0,$4)',
      [org, agent, d.device, ref],
    );
    expect(await maintainSnapshot(s.db, root, org, d, 'token', ref, next, 1)).toBe('retained');
    await s.pg.exec("UPDATE sense.device_identity SET key_ref='next'");
    expect(await maintainSnapshot(s.db, root, org, d, 'token', ref, next, 1)).toBe('retired');
  } finally {
    await unlink(join(root, ref)).catch(() => {});
    await rmdir(root);
  }
});
it('previews retention and preserves unresolved work and deduplication records', async () => {
  await s.receive([message('$q', '需要保留')]);
  await s.pg.exec("UPDATE sense.room_event SET received_at=now()-interval '10 days'");
  expect(await retain(s.db, org, { messageDays: 3 }, true)).toEqual({ messageDays: 0 });
  await s.drain();
  expect(await retain(s.db, org, { messageDays: 3 })).toEqual({ messageDays: 1 });
  expect(await retain(s.db, org, { messageDays: 3 }, true)).toEqual({ messageDays: 1 });
  expect(await rows('SELECT removed,content FROM sense.room_event')).toEqual([
    { removed: true, content: null },
  ]);
  expect(await rows('SELECT txn FROM sense.matrix_transaction')).toHaveLength(1);
});
it('defaults to observation and scopes active execution to explicit rooms and verified grants', async () => {
  expect(mode()).toBe('observe');
  expect(() => mode('production ')).toThrow();
  const secrets: Record<string, string> = {
    RS_ACTIVE_ROOMS: JSON.stringify([room]),
    RS_KEYRING: JSON.stringify(original()),
  };
  const read = (k: string) => secrets[k] ?? (k.endsWith('_ORIGIN') ? 'https://test.invalid' : 'synthetic');
  const calls: string[] = [];
  const transport: typeof fetch = async (url, options) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    const input = JSON.parse(String(options?.body ?? '{}'));
    if (path === '/authorize')
      return Response.json({
        ...input,
        expiresAt: Date.now() + 60000,
        members: [agent, input.requester],
        agentEvents: ['$q'],
        memberEvents: ['$q'],
        version: 1,
        modelLevels: ['c1'],
        audienceLevels: ['c1'],
        observing: false,
        actions: ['reply'],
      });
    if (path.endsWith('/snapshot'))
      return Response.json({ cursor: 1, canonicalSequence: 1, resyncRequired: false, state: {} });
    if (path === '/v1/chat/completions')
      return Response.json({ kind: 'accepted', requestId: input.requestId, runId: 'R' });
    if (path.endsWith('/events'))
      return Response.json({
        events: [
          { runId: 'R', type: 'TEXT_MESSAGE_CONTENT', delta: 'ok' },
          {
            runId: 'R',
            type: 'RUN_FINISHED',
            finishReason: 'stop',
            usage: { turns: 1, tools: 0, tokens: 10 },
          },
        ],
        cursor: 3,
        hasMore: false,
        resyncRequired: false,
      });
    if (path.includes('/send/')) return Response.json({ event_id: '$sent' });
    throw Error('unexpected network');
  };
  const p = livePorts(s.db, s.config, 'pilot', read, transport);
  expect(p.files).toBeUndefined();
  await s.receive([message('$q', '问题'), { ...message('$excluded', '其他房间'), room_id: '!second:x' }]);
  await workerCycle(s.db, org, p);
  expect(calls.filter((x) => x.includes('/send/'))).toHaveLength(1);
  expect(await rows("SELECT state FROM sense.work WHERE room='!second:x'")).toEqual([{ state: 'queued' }]);
  const stop = new AbortController();
  stop.abort();
  await serveWorker(s.db, org, p, stop.signal);
  secrets.RS_ACTIVE_ROOMS = JSON.stringify([room, '!second:x']);
  expect(() => livePorts(s.db, s.config, 'pilot', read, transport)).toThrow();
});
it('does not double-charge a retried cursor and blocks a task beyond its lifetime', async () => {
  const [id] = await s.receive([message('$q', '累计时长')]);
  await step();
  await s.pg.exec("UPDATE sense.task_meter SET started_at=now()-interval '3 hours'");
  await s.drain();
  expect((await loadWork(s.db, org, id!)).state).toBe('blocked');
  expect(s.sent.size).toBe(0);
});
const reply = (event_id: string) => ({ 'm.relates_to': { 'm.in_reply_to': { event_id } } });
it.each(['turns', 'tokens'])(
  'meters %s across related runs and stops only the over-budget task',
  async (kind) => {
    await s.pg.query('INSERT INTO sense.room_control(org,room,task_token_limit) VALUES($1,$2,100)', [
      org,
      room,
    ]);
    const ports = {
      ...s.ports,
      platform: {
        ...s.ports.platform,
        async read(runId: string, after: string | null) {
          return {
            runId,
            after,
            state: 'complete' as const,
            cursor: runId,
            text: '收到',
            usage: { turns: kind === 'turns' ? 22 : 1, tools: 0, tokens: kind === 'tokens' ? 60 : 1 },
          };
        },
      },
    };
    const [first] = await s.receive([message('$first', '第一个问题')]);
    await workNext(s.db, org, ports);
    const event = [...s.sent.values()][0]!.event;
    const [second] = await s.receive([message('$second', '继续处理', reply(event))]);
    expect((await loadWork(s.db, org, second!)).task_id).toBe(first);
    await workNext(s.db, org, ports);
    expect(s.sent.size).toBe(1);
    expect((await loadWork(s.db, org, second!)).state).toBe('blocked');
    expect(await rows('SELECT blocked FROM sense.task_meter')).toEqual([{ blocked: 'task_' + kind }]);
    await s.receive([message('$other', '独立问题')]);
    await s.drain();
    expect(s.sent.size).toBe(2);
  },
);
it('BUG-01 fences queued and delayed work across pause and release, allowing new requests', async () => {
  const [old] = await s.receive([message('$old', '旧请求')]);
  await s.pg.exec("UPDATE sense.work SET due=now()+interval '1 hour'");
  await s.pg.query('INSERT INTO sense.room_control(org,room,paused) VALUES($1,$2,true)', [org, room]);
  await s.drain();
  await s.pg.exec('UPDATE sense.room_control SET paused=false;UPDATE sense.work SET due=now()');
  await s.drain();
  expect((await loadWork(s.db, org, old!)).state).toBe('blocked');
  expect(s.sent.size).toBe(0);
  await s.receive([message('$new', '新请求')]);
  await s.drain();
  expect(s.sent.size).toBe(1);
});
it('BUG-02 repairs a pre-submit media failure without refreshing the deadline or double submit', async () => {
  const [id] = await s.receive([
    message('$log', 'app.log', { ...silent, msgtype: 'm.file', url: 'mxc://example.invalid/log' }),
    message('$q', '分析 app.log', reply('$log')),
  ]);
  const initial = await loadWork(s.db, org, id!);
  for (let i = 0; i < 5; i++) {
    await s.pg.exec('UPDATE sense.work SET due=now()');
    await step();
  }
  expect((await loadWork(s.db, org, id!)).state).toBe('review');
  expect(s.runs.size).toBe(0);
  s.media.set('log', Buffer.from('ERROR recovered'));
  expect(await resumeReview(s.db, org, room, id!)).toBe(true);
  expect(await resumeReview(s.db, org, room, id!)).toBe(false);
  await s.drain();
  expect(s.sent.size).toBe(1);
  expect(s.runs.size).toBe(1);
  expect((await loadWork(s.db, org, id!)).deadline).toEqual(initial.deadline);
});
it('BUG-03 fences overdue first reply after submission and requests remote stop', async () => {
  await s.receive([message('$q', '测试')]);
  await step();
  await s.pg.exec("UPDATE sense.work SET deadline=now()-interval '1 second'");
  await s.drain();
  expect(s.sent.size).toBe(0);
  expect(await rows('SELECT reason FROM sense.work')).toEqual([{ reason: 'first_response_timeout' }]);
  expect(await rows('SELECT remote_stop FROM sense.agent_run')).toEqual([{ remote_stop: 'confirmed' }]);
});
it('BUG-04 maximum followup still has a delivery window and is cleaned after use', async () => {
  await s.receive([message('$q', '追问')]);
  await workNext(s.db, org, {
    ...s.ports,
    platform: {
      ...s.ports.platform,
      async read(runId, after) {
        return { runId, after, state: 'complete', text: '还需要吗？', cursor: 'end', followupMs: 86400000 };
      },
    },
  });
  expect(
    await rows('SELECT due<expires_at AS valid FROM sense.work JOIN sense.agent_run USING(request_id)'),
  ).toEqual([{ valid: true }]);
  await s.pg.exec(
    "UPDATE sense.work SET due=due-interval '24 hours 1 second',deadline=now()-interval '23 hours';UPDATE sense.agent_run SET expires_at=expires_at-interval '24 hours 1 second'",
  );
  await expire(s.db, org);
  await workerCycle(s.db, org, s.ports);
  expect(s.sent.size).toBe(1);
  expect(await rows('SELECT body FROM sense.outbound_delivery')).toEqual([{ body: '' }]);
});

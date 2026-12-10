import { beforeAll, afterAll, beforeEach, it, expect, vi } from 'vitest';
import { simulation, org, room, agent, member, message } from '../simulation.js';
import { loadWork } from '../src/planner.js';
import { workNext, workerCycle, segments } from '../src/worker.js';
import { createHash } from 'node:crypto';
import { expire, sealedData, deviceVault } from '../src/secure.js';
import { authorizeMember, resumeReview } from '../src/controls.js';
import { adminServer } from '../src/admin.js';
import { matrixPorts, c7Platform, platformHttp, projectPage } from '../src/adapters.js';
import { createInbox } from '../src/inbox.js';
import { syncDevice } from '../src/device.js';
import { inspectConfig } from '../src/inspect.js';
import { decodeText } from '../src/material.js';
import { Runtime } from '../src/runtime.js';
import { scoreBatch, scoringHttp, recommendThreshold } from '../src/scoring.js';
import { parseConfig } from '../src/config.js';
import { mkdtemp, readFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { schema } from '../src/db.js';
it('keeps short code fences intact and reads timing only from the terminal envelope', () => {
  const code = '```ts\n[wait:10]\n```';
  expect(segments('a'.repeat(25) + '\n' + code, 32)).toEqual(['a'.repeat(25) + '\n', code]);
  const events = [
    { runId: 'r', type: 'TEXT_MESSAGE_CONTENT' as const, delta: code },
    {
      runId: 'r',
      type: 'RUN_FINISHED' as const,
      finishReason: 'stop',
      deliveryControl: { segmentDelayMs: 500 },
    },
  ];
  expect(projectPage('r', '0', { events, cursor: 1, hasMore: false, resyncRequired: false })).toMatchObject({
    state: 'complete',
    text: code,
    segmentDelayMs: 500,
  });
  events[1]!.deliveryControl!.segmentDelayMs = -1;
  expect(() => projectPage('r', '0', { events, cursor: 1, hasMore: false, resyncRequired: false })).toThrow();
});
let s: Awaited<ReturnType<typeof simulation>>;
beforeAll(async () => {
  s = await simulation();
  await s.pg.exec(schema);
}, 30000);
afterAll(() => s.pg.close());
beforeEach(async () => {
  await s.pg
    .exec(`TRUNCATE sense.event_route,sense.work,sense.agent_run,sense.outbound_delivery,sense.sent_part,
 sense.session_map,sense.speech,sense.speak_lease,sense.task_card,sense.room_attachment,sense.room_event,
 sense.tombstone,sense.event_outbox,sense.matrix_transaction,sense.consume_receipt,sense.attention_log,
 sense.rollup,sense.room_fact,sense.file_delivery,sense.room_control,sense.room_usage,sense.operation_log,sense.device_identity`);
  s.visible.clear();
  s.sent.clear();
  s.runs.clear();
  s.media.clear();
  s.respond('模拟结果');
});
const silent = { 'm.mentions': { user_ids: [] } };
const step = () => workNext(s.db, org, s.ports);
const job = async () => loadWork(s.db, org, (await s.receive([message('$q', '测试')]))[0]!);
const rows = async (sql: string) => (await s.pg.query<Record<string, unknown>>(sql)).rows;
const due = () => s.pg.exec('UPDATE sense.work SET due=now()');
it('seals partial and held content by request and wipes expired timers', async () => {
  const w = await job();
  await step();
  const partial = String((await rows('SELECT partial FROM sense.agent_run'))[0]!.partial);
  expect(partial).toMatch(/^v1\./);
  expect(() => s.ports.cipher.open('other/partial', partial)).toThrow();
  expect(() => sealedData(randomBytes(32)).open(w.request_id + '/partial', partial)).toThrow();
  const ports = {
    ...s.ports,
    platform: {
      ...s.ports.platform,
      async read(runId: string, after: string | null) {
        return { runId, after, text: '秘密', state: 'complete' as const, cursor: 'end', followupMs: 10000 };
      },
    },
  };
  await workNext(s.db, org, ports);
  expect((await rows('SELECT body FROM sense.outbound_delivery'))[0]!.body).toMatch(/^v1\./);
  await s.pg.exec('UPDATE sense.agent_run SET expires_at=now()');
  await expire(s.db, org);
  await due();
  await s.drain();
  expect(await rows('SELECT body,status FROM sense.outbound_delivery')).toEqual([
    { body: '', status: 'expired' },
  ]);
  expect(s.sent.size).toBe(0);
});
it('stores only device references, resumes after restart and isolates media keys', async () => {
  const path = await mkdtemp(join(tmpdir(), 'rs-vault-')),
    cipher = sealedData(randomBytes(32));
  const d = { agent, device: 'D1' };
  const config = {
    ...s.config,
    rooms: { [room]: { encrypted: true, agents: [agent], level: 'c2' as const } },
  };
  const request = vi.fn(async () =>
    Response.json({ user_id: agent, device_id: d.device, access_token: 'protected-token' }),
  );
  const vault = () =>
    deviceVault(path, org, cipher, async (token, cursor) => {
      expect(token).toBe('protected-token');
      return {
        trusted: true,
        checkpoint: 's1',
        events: cursor
          ? []
          : [
              message('$f', 'a.log', {
                msgtype: 'm.file',
                file: {
                  url: 'mxc://x/blob',
                  key: 'private-key',
                  hashes: { sha256: Buffer.alloc(32).toString('base64') },
                },
              }),
            ],
      };
    });
  try {
    const sync = () => syncDevice(s.db, config, d, vault(), { origin: 'https://x', asToken: 'as' }, request);
    expect(await sync()).toBe(1);
    expect(await sync()).toBe(0);
    expect(request).toHaveBeenCalledTimes(1);
    const ref = (await rows('SELECT encryption FROM sense.room_attachment'))[0]!.encryption as {
      keyRef: string;
    };
    expect((await vault().file(d, ref.keyRef)).key).toBe('private-key');
    await expect(vault().file({ ...d, device: 'D2' }, ref.keyRef)).rejects.toThrow();
    for (const f of await readdir(path))
      expect(await readFile(join(path, f), 'utf8')).not.toMatch(/private-key|protected-token/);
    expect(JSON.stringify(await rows('SELECT content FROM sense.room_event'))).not.toContain('private-key');
  } finally {
    for (const f of await readdir(path)) await unlink(join(path, f));
    await rmdir(path);
  }
});
it('edits replace the pending batch once without extending the original deadline', async () => {
  const first = await job();
  const [next] = await s.receive([
    message('$edit', '* 新问题', {
      'm.new_content': { msgtype: 'm.text', body: '新问题' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$q' },
    }),
  ]);
  expect(next).toBeTruthy();
  expect((await loadWork(s.db, org, next!)).deadline).toEqual(first.deadline);
  await s.drain();
  expect(s.runs.size).toBe(1);
  expect([...s.runs.values()][0]!.prompt).toContain('新问题');
  expect(s.sent.size).toBe(1);
});
it('rejects forged edits and suppresses stale edits after submission', async () => {
  await job();
  await step();
  await s.receive([
    message('$e', '* 变更', {
      'm.new_content': { msgtype: 'm.text', body: '变更' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$q' },
    }),
  ]);
  await s.drain();
  expect(s.sent.size).toBe(0);
});
it('asks for a unique file locally and honors explicit reply despite identical names', async () => {
  const pair = ['a', 'b'].map((id) =>
    message('$' + id, 'app.log', { ...silent, msgtype: 'm.file', url: 'mxc://example.invalid/' + id }),
  );
  await s.receive([...pair, message('$q', '分析 app.log')]);
  await s.drain();
  expect(s.runs.size).toBe(0);
  expect([...s.sent.values()][0]?.body).toContain('直接回复');
  s.media.set('b', Buffer.from('ERROR B'));
  await s.receive([
    message('$q2', '分析 app.log', { 'm.relates_to': { 'm.in_reply_to': { event_id: '$b' } } }),
  ]);
  await s.drain();
  expect([...s.runs.values()][0]!.prompt).toContain('ERROR B');
});
it.each(['typing_block', 'quiet_window', 'budget', 'paused'])(
  'prevents %s before model submission',
  async (reason) => {
    const [id] = await s.receive([message('$q', '谁来验证？', silent)]);
    if (reason === 'typing_block') {
      const body = {
        events: [],
        ephemeral: [{ type: 'm.typing', room_id: room, content: { user_ids: [member] } }],
      };
      await createInbox(s.db, s.config)('typing', [], body);
    } else if (reason === 'quiet_window') await s.pg.exec('UPDATE sense.room_event SET received_at=now()');
    else
      await s.pg.query('INSERT INTO sense.room_control(org,room,daily_limit,paused) VALUES($1,$2,0,$3)', [
        org,
        room,
        reason === 'paused',
      ]);
    await s.drain();
    expect(s.runs.size).toBe(0);
    expect((await rows('SELECT reason FROM sense.work'))[0]!.reason).toBe(reason);
    expect((await loadWork(s.db, org, id!)).state).toBe('blocked');
  },
);
it('A-09 blocks unsolicited claims without a task', async () => {
  s.respond('我来处理');
  await job();
  await s.drain();
  expect(s.sent.size).toBe(0);
  expect(await rows('SELECT reason FROM sense.work')).toEqual([{ reason: 'missing_task' }]);
});
it('charges cumulative usage once, delays segments and still serves an explicit user', async () => {
  await job();
  await s.pg.query('INSERT INTO sense.room_control(org,room,daily_limit) VALUES($1,$2,0)', [org, room]);
  const ports = {
    ...s.ports,
    platform: {
      ...s.ports.platform,
      async read(runId: string, after: string | null) {
        return after
          ? {
              runId,
              after,
              text: '末尾',
              cursor: 'b',
              state: 'complete' as const,
              usage: { turns: 2, tools: 0, tokens: 70 },
              segmentDelayMs: 30000,
            }
          : {
              runId,
              after,
              text: 'a'.repeat(4000),
              cursor: 'a',
              state: 'partial' as const,
              usage: { turns: 1, tools: 0, tokens: 40 },
            };
      },
    },
  };
  await workNext(s.db, org, ports);
  await workNext(s.db, org, ports);
  expect(s.sent.size).toBe(1);
  await due();
  await s.drain();
  expect(s.sent.size).toBe(2);
  expect(Number((await rows('SELECT tokens FROM sense.room_usage'))[0]!.tokens)).toBe(70);
});
it('resumes manual review only for the same room without another submit', async () => {
  const before = s.submissions(),
    w = await job();
  for (let i = 0; i < 5; i++) {
    s.fault.read = true;
    await step();
    await due();
  }
  expect(await resumeReview(s.db, org, '!other:x', w.id)).toBe(false);
  expect(await resumeReview(s.db, org, room, w.id)).toBe(true);
  await s.drain();
  expect(s.submissions() - before).toBe(1);
  expect(s.sent.size).toBe(1);
});
it('scopes grants to actual members, room classification and agent', async () => {
  const w = await job();
  const m = {
    requester: member,
    org,
    room,
    thread: null,
    agent,
    members: new Set([agent, member]),
    agentEvents: s.visible,
    memberEvents: s.visible,
    version: 1,
    modelLevels: ['c1'],
    audienceLevels: ['c2'],
    actions: ['reply' as const],
    observing: false,
  };
  expect(authorizeMember(s.config, w, m).audienceAllowed).toBe(false);
  expect(() => authorizeMember(s.config, w, { ...m, members: new Set([member]) })).toThrow();
});
it('routes direct rooms only for the bound member', async () => {
  const cfg = parseConfig(
    JSON.stringify({
      ...s.config,
      rooms: { [room]: { level: 'c1', encrypted: false, agents: [agent], directMember: member } },
    }),
  );
  const events = [
    message('$direct', '你好', silent),
    { ...message('$wrong', '不应入库'), sender: '@other:x' },
  ];
  await createInbox(s.db, cfg)('dm', events, { events });
  expect(await rows('SELECT id,reason FROM sense.attention_log')).toEqual([
    { id: '$direct', reason: 'mention' },
  ]);
});
it('recognizes resolved natural topics and discloses missing references', async () => {
  await s.receive([
    message('$d', '发布方案最终决定先灰度', silent),
    message('$q', '继续', { 'm.relates_to': { 'm.in_reply_to': { event_id: '$missing' } } }),
  ]);
  await s.drain();
  expect(await rows('SELECT valid_from FROM sense.room_fact')).toEqual([{ valid_from: '$d' }]);
  expect([...s.sent.values()][0]?.body).toContain('历史不可读');
});
it('decodes split multibyte input and separates version findings from syntax', () => {
  const text = 'x'.repeat(65535) + '中文🚀';
  expect(decodeText(Buffer.from(text))).toBe(text);
  const data = Buffer.from('{"rooms":{"x":{"level":"c1","encrypted":true}}}');
  expect(inspectConfig('json', data, 'room-sense/v1.5').findings).toContain('encryption-policy');
  expect(inspectConfig('json', data, 'unknown').rules).toBe('not-evaluated');
});
it('scores authorized inputs over a fixed HTTPS route and suggests thresholds from labeled examples', async () => {
  const e = message('$x', '部署失败', silent);
  await createInbox(s.db, s.config)('soft', [e], { events: [e] });
  const model = scoringHttp('https://model.invalid', 'fake', async (_, opts) =>
    Response.json({ scores: [{ key: JSON.parse(String(opts?.body)).items[0].key, score: 0.87 }] }),
  );
  expect(
    await scoreBatch(s.db, [{ org, room, agent, id: '$x', revision: 1, text: '部署失败' }], model),
  ).toEqual({ updated: 1, fallback: 0 });
  expect(
    recommendThreshold([
      { score: 0.8, expected: true },
      { score: 0.1, expected: false },
    ]),
  ).toMatchObject({ falsePositive: 0, falseNegative: 0 });
  expect(recommendThreshold([])).toBeNull();
});
it('verifies platform receipts, retries a pending stop and freezes mismatched C7 pages', async () => {
  const api = platformHttp(
    'https://platform.invalid',
    'fake',
    {
      encode: (action, input) => ({ path: '/' + action, body: input }),
      receipt: () => ({ kind: 'accepted', requestId: 'other', runId: 'r' }),
      stopped: () => ({ runId: 'r', confirmed: true }),
    },
    async () => Response.json({}),
  );
  expect((await api.submit('id', 's', 'q')).kind).toBe('unknown');
  const bad = { ...s.ports.platform, stop: async () => ({ confirmed: false, runId: 'wrong' }) };
  const w = await job();
  await step();
  await new Runtime(s.db, bad).cancel(w.request_id);
  await new Runtime(s.db, s.ports.platform).retryStops(org);
  expect(await rows('SELECT remote_stop FROM sense.agent_run')).toEqual([{ remote_stop: 'confirmed' }]);
  expect(() =>
    projectPage('r', '1', {
      events: [{ type: 'TEXT_MESSAGE_CONTENT', delta: 'x' }],
      cursor: 2,
      hasMore: false,
      resyncRequired: false,
    }),
  ).toThrow();
});
it('starts from the snapshot and uses only the matching run and explicit finish reason', async () => {
  const w = await job();
  const api = c7Platform(s.ports.platform, 'https://c7.invalid', 'fake', async (url) => {
    if (String(url).endsWith('snapshot'))
      return Response.json({ cursor: 15, canonicalSequence: 10, resyncRequired: false, state: {} });
    expect(String(url)).toContain('afterCursor=15');
    const runId = 'run-' + w.request_id;
    return Response.json({
      events: [
        { runId: 'other', type: 'TEXT_MESSAGE_CONTENT', delta: 'wrong' },
        { runId, type: 'TEXT_MESSAGE_CONTENT', delta: '对账通过' },
        { runId, type: 'RUN_FINISHED', finishReason: 'stop' },
      ],
      cursor: 18,
      hasMore: false,
      resyncRequired: false,
    });
  });
  await workNext(s.db, org, { ...s.ports, platform: api });
  expect([...s.sent.values()][0]?.body).toBe('对账通过');
});
it('routes Matrix interactions with bound identity and never posts plaintext to encrypted rooms', async () => {
  const w = await job();
  const calls: string[] = [];
  const request: typeof fetch = async (url) => {
    calls.push(String(url));
    return Response.json({ event_id: '$ok', content_uri: 'mxc://x/report' });
  };
  const p = matrixPorts(s.config, 'https://matrix.invalid', 'fake', async () => true, request);
  await p.interaction(w, { kind: 'read', event: '$q' }, () => {});
  await p.interaction(w, { kind: 'typing', on: true }, () => {});
  await p.interaction(w, { kind: 'reaction', event: '$q', emoji: '👍', txn: 't' }, () => {});
  expect(await p.send(w, '测试', 'abc')).toBe('$ok');
  expect(calls.every((x) => x.includes('user_id=%40ops%3Ax'))).toBe(true);
  const encrypted = matrixPorts(
    { ...s.config, rooms: { [room]: { level: 'c2', agents: [agent], encrypted: true } } },
    'https://matrix.invalid',
    'fake',
    async () => true,
    request,
  );
  await expect(encrypted.send(w, '明文', 'txn')).rejects.toThrow();
  expect(calls).toHaveLength(4);
});
it('rechecks a backfilled Matrix quote and withholds a changed answer', async () => {
  s.visible.add('$old');
  await s.receive([message('$q', '继续', { 'm.relates_to': { 'm.in_reply_to': { event_id: '$old' } } })]);
  let text = '可见历史';
  const adapter = matrixPorts(
    s.config,
    'https://matrix.invalid',
    'fake',
    async () => true,
    async () => Response.json(message('$old', text)),
  );
  const p = { ...s.ports, history: adapter.history };
  await workNext(s.db, org, p);
  expect([...s.runs.values()][0]!.prompt).toContain('可见历史');
  text = '已修改';
  await workNext(s.db, org, p);
  expect(s.sent.size).toBe(0);
});
it('restarts a trimmed session with a degraded packet and a new session ID', async () => {
  await job();
  await workNext(s.db, org, {
    ...s.ports,
    platform: {
      ...s.ports.platform,
      async read(runId, after) {
        return { runId, after, cursor: '0', text: '', state: 'trimmed' };
      },
    },
  });
  await s.receive([message('$new', '下一条')]);
  await s.drain();
  expect((await rows('SELECT DISTINCT session_id FROM sense.agent_run')).length).toBe(2);
  expect(JSON.parse([...s.runs.values()].at(-1)!.prompt).digest.degraded).toBe(true);
});
it('preserves all 28 original gateway regressions against the archived manifest', async () => {
  const entries = (await readFile('packages/room-sense/gateway-tests.sha256', 'utf8')).trim().split(/\r?\n/);
  expect(new Set(entries).size).toBe(28);
  for (const entry of entries) {
    const [sum, path] = entry.split('  ');
    expect(path).toMatch(/^(packages|test)\/[\w./-]+\.spec\.ts$/);
    expect(
      createHash('sha256')
        .update(await readFile(path!))
        .digest('hex'),
      path,
    ).toBe(sum);
  }
});
it('uses one governed Matrix upload and a thread-bound message for a generated file', async () => {
  const requests: { url: string; body: unknown }[] = [];
  const m = matrixPorts(
    s.config,
    'https://matrix.invalid',
    'fake',
    async () => true,
    async (url, options) => {
      requests.push({ url: String(url), body: options?.body });
      return Response.json(
        String(url).includes('/upload') ? { content_uri: 'mxc://x/report' } : { event_id: '$delivery' },
      );
    },
  );
  s.respond(JSON.stringify({ type: 'file', filename: 'report.md', content: '模拟报告' }));
  await s.receive([
    message('$q', '生成 .md 报告', { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } }),
  ]);
  const cycle = await workerCycle(s.db, org, { ...s.ports, ...m });
  expect(cycle.processed).toBe(2);
  expect(requests).toHaveLength(2);
  expect(JSON.parse(String(requests[1]!.body))).toMatchObject({
    msgtype: 'm.file',
    body: 'report.md',
    url: 'mxc://x/report',
    'm.relates_to': { event_id: '$root' },
  });
});
it('pausing a room after the first page prevents subsequent delivery even after release', async () => {
  await job();
  await step();
  await s.pg.query('INSERT INTO sense.room_control(org,room,paused) VALUES($1,$2,true)', [org, room]);
  await s.drain();
  await s.pg.exec('UPDATE sense.room_control SET paused=false');
  await workerCycle(s.db, org, s.ports);
  expect(s.sent.size).toBe(0);
  expect(await rows('SELECT remote_stop FROM sense.agent_run')).toEqual([{ remote_stop: 'confirmed' }]);
});
it('admin control enforces pause, alerts, authentication and safe limits', async () => {
  const token = 'test'.repeat(8),
    server = adminServer(s.db, s.config, token);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/admin/';
    const save = (limit: number) =>
      fetch(base + 'control?room=' + room, {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + token },
        body: JSON.stringify({ paused: true, daily_limit: limit }),
      });
    expect((await fetch(base + 'overview?room=' + room)).status).toBe(401);
    expect((await save(-1)).status).toBe(400);
    expect((await save(0)).status).toBe(200);
    const data = await (
      await fetch(base + 'overview?room=' + room, { headers: { Authorization: 'Bearer ' + token } })
    ).json();
    expect(data).toMatchObject({ alerts: ['budget_exhausted'], counts: { paused: 1 } });
  } finally {
    server.close();
  }
});

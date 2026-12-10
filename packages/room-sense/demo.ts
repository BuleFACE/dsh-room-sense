import { PGlite } from '@electric-sql/pglite';
import { schema, type Database } from './src/db.js';
import { createInbox } from './src/inbox.js';
import { createRouter, type Reference } from './src/consumer.js';
import { context, decide } from './src/context.js';
import { parseConfig } from './src/config.js';
import { publishNext } from './src/outbox.js';
import { Runtime, type Platform } from './src/runtime.js';
import { reserve, maySend, acknowledge } from './src/governor.js';

const engine = new PGlite();
const db: Database = { transaction: (work) => engine.transaction((tx) => work(tx)) };
const org = 'demo',
  room = '!sandbox:example',
  agent = '@ops:example';
const config = parseConfig(
  JSON.stringify({
    org,
    registration: 'test',
    rooms: {
      [room]: { level: 'c1', encrypted: false, agents: [agent] },
    },
  }),
);
try {
  await engine.exec(schema);
  const events = [
    {
      event_id: '$plan',
      room_id: room,
      sender: '@member:example',
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: '已决定先在测试房间部署。' },
    },
    {
      event_id: '$recent',
      room_id: room,
      sender: '@member:example',
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: '测试环境已准备好。' },
    },
    {
      event_id: '$example',
      room_id: room,
      sender: '@member:example',
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: '谁来验证一下这次部署？' },
    },
  ];
  const inbox = createInbox(db, config);
  await inbox('txn', events, { events });
  await inbox('txn', events, { events });
  const platform: Platform = {
    async submit() {
      throw Error('simulated lost response');
    },
    async lookup(requestId) {
      return { kind: 'accepted', requestId, runId: 'run-1' };
    },
  };
  const queue: Reference[] = [];
  while (
    await publishNext(db, {
      async publish(subject, data, opts) {
        queue.push({ subject, data, msgId: opts.msgId });
        const ref = JSON.parse(Buffer.from(data).toString());
        console.log('模拟总线，仅发送事件引用', subject, ref.event_id);
      },
      async close() {},
    })
  ) {
    /* drain simulated bus */
  }
  const route = createRouter(db, config);
  for (const message of queue) await route(message);
  console.log('重复投递处理', await route(queue[0]!));
  const {
    rows: [signal],
  } = await engine.query<{ id: string; score: number; revision: number; body: string }>(
    `
    SELECT id,score,revision,content->>'body' AS body FROM sense.room_event
    JOIN sense.attention_log USING(org,room,id,revision)
    JOIN sense.event_route USING(org,room,id,revision,agent)
    WHERE NOT removed AND decision='candidate' AND reason='claim_candidate' AND org=$1 AND room=$2 AND agent=$3`,
    [org, room, agent],
  );
  if (!signal) throw Error('no trigger');
  const rt = new Runtime(db, platform);
  const scope = { org, room, thread: null, allowed: events.map((e) => e.event_id) };
  await decide(db, scope, '部署范围', '$plan');
  const packet = await context(db, scope, signal.id, agent, 4096);
  console.log('有效决策', packet.digest.decisions.length, '近期消息', packet.recent.length);
  const request = await rt.submit({
    org,
    room,
    agent,
    thread: null,
    sources: [[signal.id, signal.revision]],
    prompt: JSON.stringify(packet),
  });
  await rt.reconcile(request);
  console.log('模拟响应丢失，按请求标识找回原执行');
  await rt.append(request, { runId: 'run-1', after: null, cursor: 'a', text: '我来', state: 'partial' });
  await new Runtime(db, platform).append(request, {
    runId: 'run-1',
    after: 'a',
    cursor: 'b',
    text: '验证部署。',
    state: 'complete',
  });
  const intent = {
    org,
    room,
    agent,
    score: signal.score,
    proactive: true,
    authorized: true,
    observing: false,
    cancelled: false,
    typing: false,
    budgetAvailable: true,
    claim: { id: 'task-1', title: '验证部署', refs: [signal.id] },
  };
  const lease = await reserve(db, intent);
  if (!('version' in lease) || !(await maySend(db, intent, lease.version))) throw Error('not allowed');
  const {
    rows: [action],
  } = await engine.query<{ body: string }>(
    "SELECT body FROM sense.outbound_delivery WHERE request_id=$1 AND status='held'",
    [request],
  );
  if (!action) throw Error('missing complete action');
  console.log('模拟 Matrix 回帖', action.body);
  await acknowledge(db, intent, lease.version, '$demo-receipt');
  console.log('任务回执', (await engine.query('SELECT title,status,claim_event FROM sense.task_card')).rows);
} finally {
  await engine.close();
}

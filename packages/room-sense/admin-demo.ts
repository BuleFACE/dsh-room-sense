import { PGlite } from '@electric-sql/pglite';
import { randomBytes } from 'node:crypto';
import { adminServer } from './src/admin.js';
import { schema, type Database } from './src/db.js';
import { createInbox } from './src/inbox.js';
import { scoreBatch } from './src/scoring.js';
import { createRouter } from './src/consumer.js';

const engine = new PGlite();
const db: Database = { transaction: (fn) => engine.transaction((tx) => fn(tx)) };
await engine.exec(schema);
const agent = '@ops:example.org',
  org = 'demo';
const rooms = ['!release:example.org', '!support:example.org'];
const config = {
  org,
  registration: 'demo',
  rooms: Object.fromEntries(
    rooms.map((room) => [room, { level: 'c1' as const, encrypted: false, agents: [agent] }]),
  ),
};
for (const [index, room] of rooms.entries()) {
  const texts = [
    '【发布】决定：先在测试房间验证',
    '【测试】待办：确认回滚记录',
    '谁来验证一下？',
    '部署失败，请查日志',
    '@ops:example.org 处理一下',
    '已收到',
  ];
  const events = texts.slice(index).map((body, i) => ({
    room_id: room,
    event_id: '$' + index + '-' + i,
    sender: '@human:example.org',
    type: 'm.room.message',
    content: { msgtype: 'm.text', body },
  }));
  await createInbox(db, config)('demo-' + index, events, { events });
  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO sense.task_card(org,room,agent,id,title,refs,status,claim_event)
       VALUES($1,$2,$3,$4,'合成任务',$5,'claimed',$6)`,
      [
        org,
        room,
        agent,
        randomBytes(16).toString('hex'),
        JSON.stringify([events[0]!.event_id]),
        '$demo-' + index,
      ],
    );
    await tx.query(
      `INSERT INTO sense.operation_log(org,room,kind,ref,outcome) VALUES($1,$2,'task','demo','claimed')`,
      [org, room],
    );
  });
  const sample = {
    ...events[0]!,
    event_id: '$sample-' + index,
    content: { msgtype: 'm.file', body: 'example.log', url: 'mxc://example.org/example' },
  };
  await createInbox(db, config)('attachment-' + index, [sample], { events: [sample] });
  await scoreBatch(
    db,
    events.map((e) => ({ org, room, id: e.event_id, revision: 1, agent, text: e.content.body })),
    async (batch) => batch.map((x) => ({ key: x.key, score: x.text.includes('失败') ? 0.75 : 0.1 })),
  );
}
const route = createRouter(db, config);
const references = await engine.query<{ subject: string; msg_id: string; payload: unknown }>(
  'SELECT subject,msg_id,payload FROM sense.event_outbox ORDER BY seq',
);
for (const ref of references.rows)
  await route({ subject: ref.subject, msgId: ref.msg_id, data: Buffer.from(JSON.stringify(ref.payload)) });
const token = randomBytes(24).toString('hex');
const server = adminServer(db, config, token);
server.listen(8091, '127.0.0.1', () =>
  console.log('仅合成数据 http://127.0.0.1:8091/\n本次临时演示令牌', token),
);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => server.close(() => void engine.close()));

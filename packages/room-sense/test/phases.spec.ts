import { beforeAll, beforeEach, afterAll, it, expect } from 'vitest';
import { simulation, message, org, agent, room, member } from '../simulation.js';
import { segments, workNext } from '../src/worker.js';
import { loadWork } from '../src/planner.js';
import { decodeText, timeline } from '../src/material.js';
import { adminServer } from '../src/admin.js';

let s: Awaited<ReturnType<typeof simulation>>;
beforeAll(async () => {
  s = await simulation();
}, 30000);
afterAll(() => s.pg.close());
beforeEach(async () => {
  await s.pg
    .exec(`TRUNCATE sense.event_route,sense.work,sense.agent_run,sense.outbound_delivery,sense.sent_part,
 sense.session_map,sense.speech,sense.speak_lease,sense.task_card,sense.room_attachment,sense.room_event,
 sense.tombstone,sense.event_outbox,sense.matrix_transaction,sense.consume_receipt,sense.attention_log,
 sense.rollup,sense.room_fact,sense.file_delivery`);
  s.fault.revoked = false;
  s.fault.typing = false;
  s.fault.version = 1;
  s.sent.clear();
  s.media.clear();
  s.runs.clear();
  s.visible.clear();
  s.respond('结果');
});
const retry = () => s.pg.exec("UPDATE sense.work SET due=now() WHERE reason='retry'");
const step = () => workNext(s.db, org, s.ports);
const silent = { 'm.mentions': { user_ids: [] } };
const reply = (event_id: string) => ({ 'm.relates_to': { 'm.in_reply_to': { event_id } } });
it('A-31/32/34 merges same sender, separates threads/rooms/agents and rejects echoes', async () => {
  const jobs = await s.receive([
    message('$1', '第一条'),
    message('$2', '第二条', silent),
    message('$3', '独立线程', { 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } }),
    { ...message('$4', '独立房间'), room_id: '!second:x' },
    message('$5', '开发', { 'm.mentions': { user_ids: ['@dev:x'] } }),
    { ...message('$6', '机器人'), sender: agent },
  ]);
  expect(jobs).toHaveLength(4);
  await s.drain();
  expect(s.runs.size).toBe(4);
  expect(s.sent.size).toBe(4);
  const inputs = [...s.runs.values()].map((r) => JSON.parse(r.prompt).trigger.question);
  expect(inputs).toContain('第一条\n第二条');
  expect(new Set([...s.sent.values()].map((x) => x.agent)).size).toBe(2);
});
it('A-36/47 lost HTTP and Matrix acknowledgements resume a single claim', async () => {
  s.fault.submit = true;
  s.fault.ack = true;
  const [id] = await s.receive([message('$q', '谁来验证？', silent)]);
  await s.drain();
  expect((await s.pg.query('SELECT status FROM sense.task_card')).rows).toEqual([{ status: 'pending' }]);
  await retry();
  await s.drain();
  expect(s.sent.size).toBe(1);
  expect((await loadWork(s.db, org, id!)).state).toBe('sent');
  expect((await s.pg.query('SELECT status FROM sense.task_card')).rows).toEqual([{ status: 'claimed' }]);
});
it('A-45 resumes long text by stable segment id and keeps control strings literal', async () => {
  const text = '[wait:900]' + '中文🚀'.repeat(1700);
  s.respond(text);
  s.fault.ack = true;
  await s.receive([message('$q', '长消息')]);
  await s.drain();
  await retry();
  await s.drain();
  expect([...s.sent.values()].map((e) => e.body).join('')).toBe(text);
  expect(segments(text).every((x) => Buffer.byteLength(x) <= 4000)).toBe(true);
});
it('A-41 live revocation after first page blocks result before delivery', async () => {
  const [id] = await s.receive([message('$q', '查询')]);
  await step();
  s.fault.revoked = true;
  await s.drain();
  expect((await loadWork(s.db, org, id!)).state).toBe('blocked');
  expect((await s.pg.query('SELECT remote_stop FROM sense.agent_run')).rows).toEqual([
    { remote_stop: 'confirmed' },
  ]);
  expect(s.sent.size).toBe(0);
});
it('checks access to background messages again after a partial page', async () => {
  await s.receive([
    { ...message('$history', '内部背景', silent), sender: '@reader:x' },
    message('$q', '问题'),
  ]);
  await step();
  expect([...s.runs.values()][0]!.prompt).toContain('内部背景');
  s.visible.delete('$history');
  await s.drain();
  expect(s.sent.size).toBe(0);
});
it('takes over expired ownership and resumes a disconnected stream once', async () => {
  const count = s.submissions();
  await s.receive([message('$q', '问题')]);
  await step();
  await s.pg.exec("UPDATE sense.work SET owner='dead', locked_until=now()+interval '1 minute'");
  expect(await step()).toBe(false);
  await s.pg.exec("UPDATE sense.work SET locked_until=now()-interval '1 second'");
  s.fault.read = true;
  await step();
  await retry();
  await Promise.all([step(), step()]);
  await s.drain();
  expect(s.submissions() - count).toBe(1);
  expect(s.sent.size).toBe(1);
});
it('holds repeated stream failures for manual review', async () => {
  const [id] = await s.receive([message('$q', '中断')]);
  for (let i = 0; i < 5; i++) {
    s.fault.read = true;
    await step();
    await retry();
  }
  expect((await loadWork(s.db, org, id!)).state).toBe('review');
  expect(await step()).toBe(false);
  expect(s.sent.size).toBe(0);
});
it('A-39/43 redacts marked lines, preserves a source, produces a downloadable report', async () => {
  s.media.set('trace', Buffer.from('password=private\nERROR failed'));
  s.respond(JSON.stringify({ type: 'file', filename: 'report.md', content: '## 检查结果' }));
  await s.receive([
    message('$log', 'trace.log', { ...silent, msgtype: 'm.file', url: 'mxc://example.invalid/trace' }),
    message('$q', '分析日志并生成 .md 报告', reply('$log')),
  ]);
  await s.drain();
  const prompt = [...s.runs.values()][0]!.prompt;
  expect(prompt).not.toContain('private');
  expect(JSON.parse(prompt).evidence[0].evidence[1].line).toBe(2);
  const mxc = [...s.sent.values()][0]!.body;
  expect(s.media.get(mxc.split('/').pop()!)?.toString()).toBe('## 检查结果');
});
it('A-40 checks configuration without submitting its contents', async () => {
  s.media.set('settings', Buffer.from('access: [private'));
  await s.receive([
    message('$config', 'prod.yaml', { ...silent, msgtype: 'm.file', url: 'mxc://example.invalid/settings' }),
    message('$q', '检查配置', reply('$config')),
  ]);
  await s.drain();
  const prompt = [...s.runs.values()][0]!.prompt;
  expect(prompt).not.toContain('private');
  expect(JSON.parse(prompt).evidence[0].check).toMatchObject({ format: 'yaml', valid: false });
  expect(decodeText(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))).toBe('中文');
});
it('A-41 revoking an attachment stops the queued reply and erases the download reference', async () => {
  s.media.set('trace', Buffer.from('ERROR'));
  await s.receive([
    message('$f', 'a.log', { ...silent, msgtype: 'm.file', url: 'mxc://example.invalid/trace' }),
    message('$q', '分析日志', reply('$f')),
  ]);
  await step();
  await s.receive([{ ...message('$del', ''), type: 'm.room.redaction', content: { redacts: '$f' } }]);
  await s.drain();
  expect(s.sent.size).toBe(0);
  expect((await s.pg.query('SELECT mxc FROM sense.room_attachment')).rows).toEqual([{ mxc: null }]);
});
it.each([true, false])('A-45 durable followup, supplementary message = %s', async (supplement) => {
  const [id] = await s.receive([message('$q', '请确认')]);
  const ports = {
    ...s.ports,
    platform: {
      ...s.ports.platform,
      async read(runId: string, after: string | null) {
        return {
          runId,
          after,
          state: 'complete' as const,
          text: '还有补充吗？',
          cursor: 'next',
          followupMs: 60000,
        };
      },
    },
  };
  await workNext(s.db, org, ports);
  expect(await step()).toBe(false);
  if (supplement) await s.receive([message('$more', '补充内容', silent)]);
  await s.pg.exec('UPDATE sense.work SET due=now() WHERE followup');
  await s.drain();
  await s.drain();
  expect((await loadWork(s.db, org, id!)).state).toBe(supplement ? 'blocked' : 'sent');
  expect(s.sent.size).toBe(supplement ? 0 : 1);
});
it('does not read unrelated adjacent files', async () => {
  await s.receive([
    message('$f', 'private.log', { ...silent, msgtype: 'm.file', url: 'mxc://example.invalid/private' }),
    message('$q', '分析日志'),
  ]);
  await s.drain();
  expect(JSON.parse([...s.runs.values()][0]!.prompt).evidence).toEqual([]);
});
it('paginates visible timeline and refuses another requester', async () => {
  const [id] = await s.receive([message('$1', '1'), message('$2', '2')]);
  const job = await loadWork(s.db, org, id!);
  const g = await s.ports.authorize(job);
  const first = await timeline(s.db, g, null, 1);
  expect(first[0]?.id).toBe('$2');
  expect((await timeline(s.db, g, first[0]!.stream_order, 1))[0]?.id).toBe('$1');
  expect(await timeline(s.db, { ...g, visible: new Set() })).toHaveLength(0);
});
it('task API verifies receipts, blocks cross-room changes, supports idempotent progress and exposes redacted metrics', async () => {
  await s.receive([
    message('$q', 'secret'),
    ...['$claim', '$progress', '$close'].map((id) => ({ ...message(id, 'secret'), sender: agent })),
  ]);
  const token = 'test'.repeat(8);
  const server = adminServer(s.db, s.config, token);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const req = (path: string, data?: unknown) =>
      fetch(base + path, {
        headers: { Authorization: 'Bearer ' + token },
        ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
      });
    const attrs = { room_id: room, agent_id: agent };
    const created = await req('/tasks', { ...attrs, title: 'secret', refs: ['$q'] });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const action = (name: string, params: object) =>
      req('/tasks/' + id + '/' + name, { ...attrs, ...params });
    expect((await action('claim', { claim_event_id: '$q' })).status).toBe(403);
    expect((await action('claim', { claim_event_id: '$claim' })).status).toBe(200);
    for (let i = 0; i < 2; i++)
      expect((await action('progress', { progress_event_id: '$progress' })).status).toBe(200);
    expect((await action('cancel', { reason: 'x', room_id: '!second:x' })).status).toBe(404);
    expect((await action('close', { evidence_event_id: '$close' })).status).toBe(200);
    expect((await action('cancel', { reason: 'late' })).status).toBe(409);
    const list = await (await req('/admin/tasks?room=' + room + '&agent=' + agent)).text();
    expect(JSON.parse(list)[0]).toMatchObject({ updates: 1, status: 'closed' });
    expect(list).not.toContain('secret');
    expect(await (await req('/admin/metrics?room=' + room)).text()).toContain('room_sense_backlog');
  } finally {
    server.close();
  }
});

import { message, simulation } from './simulation.js';
import assert from 'node:assert/strict';
const s = await simulation();
try {
  s.fault.submit = true;
  s.fault.ack = true;
  await s.receive([message('$1', '谁来验证部署？', { 'm.mentions': { user_ids: [] } })]);
  await s.drain();
  await s.pg.exec("UPDATE sense.work SET due=now() WHERE reason='retry'");
  await s.drain();
  assert.equal(s.sent.size, 1);
  assert.equal(s.submissions(), 1);
  const cards = await s.pg.query('SELECT status FROM sense.task_card');
  assert.deepEqual(cards.rows, [{ status: 'claimed' }]);
  console.log('重复收件、平台响应丢失、分两页读取及发送回执丢失，最终执行 1 次、投递 1 条、认领 1 项。');
  s.media.set('log', Buffer.from('token=secret\nERROR connection refused'));
  await s.receive([
    message('$log', 'a.log', {
      msgtype: 'm.file',
      url: 'mxc://example.invalid/log',
      'm.mentions': { user_ids: [] },
    }),
    message('$question', '分析日志并生成 .md 报告', {
      'm.relates_to': { 'm.in_reply_to': { event_id: '$log' } },
    }),
  ]);
  s.respond(JSON.stringify({ type: 'file', filename: '报告.md', content: '# 故障分析' }));
  await s.drain();
  assert.equal(s.sent.size, 2);
  assert.ok([...s.sent.values()].some((x) => x.body.startsWith('mxc://')));
  assert.ok([...s.runs.values()].every((r) => !r.prompt.includes('secret')));
  console.log('模拟日志分析和 Markdown 文件回传通过。');
} finally {
  await s.pg.close();
}

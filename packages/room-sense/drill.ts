import { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { simulation, message, org, room } from './simulation.js';
import { workerCycle, workNext } from './src/worker.js';
import { schema, type Database } from './src/db.js';
import { loadWork } from './src/planner.js';
const s = await simulation();
let pg = s.pg;
const db: Database = { transaction: (work) => pg.transaction((tx) => work(tx)) };
async function restart() {
  const image = await pg.dumpDataDir();
  await pg.close();
  pg = new PGlite({ loadDataDir: image });
  await pg.exec(schema);
}
try {
  s.fault.submit = true;
  const [id] = await s.receive([message('$run', '核对一次')]);
  await workNext(db, org, s.ports);
  assert.equal(s.sent.size, 0);
  await restart();
  s.fault.ack = true;
  await workNext(db, org, s.ports);
  assert.equal(s.sent.size, 1);
  const pending = await loadWork(db, org, id!);
  assert.equal(pending.attempts, 1);
  await restart();
  await pg.exec("UPDATE sense.work SET due=clock_timestamp() WHERE reason='retry'");
  await workerCycle(db, org, s.ports);
  assert.equal((await loadWork(db, org, id!)).state, 'sent');
  assert.equal(s.submissions(), 1);
  assert.equal(s.sent.size, 1);
  console.log('PASS 数据库快照重载两次，提交和发送回执分别丢失，实际执行及投递各一次。');
  await pg.query('INSERT INTO sense.room_control(org,room,paused) VALUES ($1,$2,true)', [org, room]);
  await restart();
  const flags = await pg.query<{ paused: boolean }>(
    'SELECT paused FROM sense.room_control WHERE org=$1 AND room=$2',
    [org, room],
  );
  assert.equal(flags.rows[0]?.paused, true);
  assert.equal((await workerCycle(db, org, s.ports)).processed, 0);
  assert.equal(s.sent.size, 1);
  console.log('PASS 停发状态跨重启保留，已确认的消息未重复发送。');
} finally {
  await pg.close();
}

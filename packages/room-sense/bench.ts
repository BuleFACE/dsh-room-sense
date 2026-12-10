import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { message, simulation, org } from './simulation.js';
import { createInbox } from './src/inbox.js';
import { decodeText } from './src/material.js';
const n = Number(process.argv[2] ?? 500);
if (!Number.isSafeInteger(n) || n < 100 || n > 50000) throw Error('expected 100..50000 events');
const s = await simulation();
try {
  const inbox = createInbox(s.db, s.config),
    times: number[] = [];
  const started = performance.now();
  let peak = process.memoryUsage().rss;
  for (let i = 0; i < n; i += 25) {
    const batch = Array.from({ length: Math.min(25, n - i) }, (_, j) => ({
      ...message('$' + (i + j), '普通消息' + j, { 'm.mentions': { user_ids: [] } }),
      sender: '@u' + (j % 10) + ':x',
      room_id: (i + j) % 2 ? '!second:x' : '!demo:x',
    }));
    const t = performance.now();
    await Promise.all([inbox('b' + i, batch, { events: batch }), inbox('b' + i, batch, { events: batch })]);
    times.push(performance.now() - t);
    peak = Math.max(peak, process.memoryUsage().rss);
  }
  const elapsed = performance.now() - started;
  const counts = await s.pg.query<{ events: number; outbox: number; active: number }>(
    `SELECT (SELECT count(*)::int FROM sense.room_event WHERE org=$1) AS events,
 (SELECT count(*)::int FROM sense.event_outbox) AS outbox,(SELECT count(*)::int FROM sense.attention_log WHERE score>=0.55) AS active`,
    [org],
  );
  assert.deepEqual(counts.rows[0], { events: n, outbox: n, active: 0 });
  times.sort((x, y) => x - y);
  const file = Buffer.alloc(8 * 1024 * 1024, 65);
  const decodeStart = performance.now();
  assert.equal(decodeText(file).length, file.length);
  const decodeMs = performance.now() - decodeStart;
  console.log(
    JSON.stringify({
      engine: 'PGlite',
      events: n,
      rooms: 2,
      batches: times.length,
      replays: times.length,
      eventsPerSecond: Math.round((1000 * n) / elapsed),
      batchP95Ms: Math.round(times[Math.ceil(times.length * 0.95) - 1]!),
      decode8MiBMs: Math.round(decodeMs),
      sampledRssMiB: Math.ceil(Math.max(peak, process.memoryUsage().rss) / 1048576),
      invariants: 'passed',
    }),
  );
} finally {
  await s.pg.close();
}

import type { Sql } from './db.js';
import { createHash } from 'node:crypto';

// Only affirmative statements with a named subject can supersede a decision.
export function conversationFact(body: string) {
  const text = body.trim();
  if (
    /[?？\n]|是否|可能|假如|建议|拟定|要不|暂不|尚未|还没|不确定|如果|是不是|考虑|待定|未决定|没有|别再|不要|据说|听说/u.test(
      text,
    )
  )
    return body;
  const choice =
    /^(?:关于|针对)?([^，。！？：:]{1,32})[，,:：]\s*(?:我们|大家)?(?:已确认|最终决定|一致同意|就按)\s*(.{1,120})[。！]?$/u.exec(
      text,
    );
  if (choice) return '【' + choice[1] + '】决定：' + choice[2];
  const owner =
    /^(?:关于|针对)?([^，。！？：:]{1,32})[，,:：]\s*由([^，。！？]{1,32})负责([^。！？]{1,80})[。！]?$/u.exec(
      text,
    );
  if (owner) return '【' + owner[1] + '】待办：' + owner[2] + '负责' + owner[3];
  return body;
}
export async function recordTopic(
  tx: Sql,
  org: string,
  room: string,
  thread: string | null,
  id: string,
  body: string,
) {
  const scope = [org, room, thread ?? ''];
  // The cut is an index into the immutable timeline. Do not copy sensitive text into summaries.
  await tx.query(
    `INSERT INTO sense.rollup AS r(org,room,thread,seen,cut) VALUES($1,$2,$3,1,NULL)
    ON CONFLICT(org,room,thread) DO UPDATE SET seen=r.seen+1,
    cut=CASE WHEN (r.seen+1)%20=0 THEN
      (SELECT stream_order FROM sense.room_event WHERE org=$1 AND room=$2 AND id=$4)
    ELSE r.cut END`,
    [...scope, id],
  );
  const natural =
    /^([^，。？！\n]{1,36}?)(?:方面|事项|方案)?(?:已经|最终|现已|确定)?(决定|确定为|定为|待确认|待办|已解决)[：:，\s]*([^。？！\n]+)[。]?$/u.exec(
      body.trim(),
    );
  const normalized =
    natural && !/[【\[]|不确定|是否|可能|假如|建议|拟定/u.test(body)
      ? '【' +
        natural[1] +
        '】' +
        (['定为', '确定为'].includes(natural[2]!) ? '决定' : natural[2]) +
        '：' +
        natural[3]
      : conversationFact(body);
  const match =
    /^(?:【([^】\n]{1,64})】|\[([^\]\n]{1,64})\])\s*(决定|决议|结论|待办|待确认|已解决)\s*[:：]\s*\S/u.exec(
      normalized.trim(),
    );
  if (!match) return;
  const title = (match[1] ?? match[2]!).trim();
  if (!title) return;
  const kind = match[3] === '待办' || match[3] === '待确认' || match[3] === '已解决' ? 'open' : 'decision';
  const topic = createHash('sha256')
    .update(JSON.stringify([title, kind]))
    .digest('hex');
  const key = [...scope, topic, id];
  await tx.query(
    `UPDATE sense.room_fact SET valid_to=$5, retired_at=now()
    WHERE org=$1 AND room=$2 AND thread=$3 AND topic=$4 AND valid_to IS NULL`,
    key,
  );
  if (match[3] !== '已解决')
    await tx.query(
      `INSERT INTO sense.room_fact(org,room,thread,topic,valid_from,kind)
    VALUES($1,$2,$3,$4,$5,$6)`,
      [...key, kind],
    );
}

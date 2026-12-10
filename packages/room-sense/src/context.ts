import type { Database } from './db.js';

interface Scope {
  org: string;
  room: string;
  thread: string | null;
  // Supplied by the authorization layer. Excludes private file-derived messages.
  allowed: string[];
}

// Store only references. Redaction of the source must remove its text from future prompts.
export async function decide(db: Database, scope: Scope, topic: string, event: string) {
  if (!topic.trim() || !scope.allowed.includes(event)) throw Error('unavailable decision');
  return db.transaction(async (tx) => {
    const key = [scope.org, scope.room, scope.thread ?? '', topic, event];
    await tx.query('LOCK TABLE sense.room_fact IN SHARE ROW EXCLUSIVE MODE');
    const existing = await tx.query(
      'SELECT 1 FROM sense.room_fact WHERE org=$1 AND room=$2 AND thread=$3 AND topic=$4 AND valid_from=$5',
      key,
    );
    if (existing.rows.length) return;
    const source = await tx.query(
      `SELECT 1 FROM sense.room_event WHERE org=$1 AND room=$2 AND coalesce(thread_root,'')=$3 AND id=$4
       AND decrypted AND NOT removed AND kind='m.room.message' AND attachments='[]'
       AND content->>'msgtype'='m.text' AND replaces IS NULL FOR UPDATE`,
      [key[0], key[1], key[2], event],
    );
    if (!source.rows.length) throw Error('unavailable decision');
    await tx.query(
      `UPDATE sense.room_fact SET valid_to=$5, retired_at=now()
       WHERE org=$1 AND room=$2 AND thread=$3 AND topic=$4 AND valid_to IS NULL`,
      key,
    );
    await tx.query(
      'INSERT INTO sense.room_fact(org,room,thread,topic,valid_from) VALUES ($1,$2,$3,$4,$5)',
      key,
    );
  });
}

export async function context(
  db: Database,
  s: Scope,
  question: string,
  agent: string,
  byteLimit: number,
  degraded = false,
) {
  if (!Number.isSafeInteger(byteLimit) || byteLimit <= 0) throw Error('invalid budget');
  const { rows } = await db.transaction((tx) =>
    tx.query<{ id: string; body: string; kind: string }>(
      `SELECT e.id,e.content->>'body' AS body,coalesce(f.kind,'recent') AS kind FROM sense.room_event e
     LEFT JOIN sense.rollup r ON r.org=e.org AND r.room=e.room AND r.thread=$3
     LEFT JOIN LATERAL (SELECT kind FROM sense.room_fact x WHERE x.org=e.org AND x.room=e.room
       AND x.thread=$3 AND x.valid_from=e.id AND x.valid_to IS NULL ORDER BY kind LIMIT 1) f ON true
     WHERE e.org=$1 AND e.room=$2 AND coalesce(e.thread_root,'')=$3 AND e.id=ANY($4::text[])
       AND (e.id=$5 OR f.kind IS NOT NULL OR r.cut IS NULL OR e.stream_order>r.cut)
       AND e.decrypted AND NOT e.removed AND e.kind='m.room.message' AND e.attachments='[]'
       AND e.content->>'msgtype'='m.text' AND e.replaces IS NULL
       AND NOT EXISTS (SELECT 1 FROM sense.room_fact old WHERE old.org=e.org AND old.room=e.room
          AND old.thread=$3 AND old.valid_from=e.id AND old.valid_to IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM sense.room_event edit WHERE edit.org=e.org AND edit.room=e.room
          AND edit.replaces=e.id AND edit.sender=e.sender AND NOT edit.removed)
     ORDER BY e.stream_order DESC`,
      [s.org, s.room, s.thread ?? '', s.allowed, question],
    ),
  );
  const trigger = rows.find((r) => r.id === question);
  if (!trigger?.body) throw Error('unavailable question');
  type Entry = { event_id: string; text: string };
  const packet = {
    trigger: { event_id: question, question: trigger.body },
    scope: { room_id: s.room, agent_id: agent, thread_root: s.thread },
    digest: { degraded, decisions: [] as Entry[], open: [] as Entry[] },
    recent: [] as Entry[],
    truncated: false,
  };
  const fits = () => Buffer.byteLength(JSON.stringify(packet)) <= byteLimit;
  if (!fits()) throw Error('question exceeds budget');
  for (const kind of ['decision', 'open', 'recent']) {
    const bucket =
      kind === 'decision' ? packet.digest.decisions : kind === 'open' ? packet.digest.open : packet.recent;
    for (const row of rows) {
      if (row.id === question || row.kind !== kind || !row.body) continue;
      bucket.unshift({ event_id: row.id, text: row.body });
      if (!fits()) {
        bucket.shift();
        packet.truncated = true;
        break;
      }
    }
  }
  return packet;
}

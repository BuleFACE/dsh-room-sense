import type { Publisher } from '../../gateway/src/bus.js';
import type { Database } from './db.js';

export async function publishNext(db: Database, publisher: Publisher, org?: string) {
  return db.transaction(async (tx) => {
    const { rows } = await tx.query<{ msg_id: string; subject: string; payload: unknown; attempts: number }>(
      `
      SELECT msg_id,subject,payload,attempts FROM sense.event_outbox
      WHERE published_at IS NULL AND NOT dead AND next_at<=now()
      AND ($1::text IS NULL OR payload->>'org'=$1)
      ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [org ?? null],
    );
    const item = rows[0];
    if (!item) return false;
    try {
      await publisher.publish(item.subject, Buffer.from(JSON.stringify(item.payload)), {
        msgId: item.msg_id,
        ttlSeconds: 7 * 86400,
      });
    } catch {
      await tx.query(
        `UPDATE sense.event_outbox SET attempts=attempts+1,dead=attempts>=9,
        next_at=now()+ interval '1 second' * $2 WHERE msg_id=$1`,
        [item.msg_id, Math.min(300, 2 ** item.attempts)],
      );
      console.warn('[sense] publish failed', item.msg_id, item.attempts + 1);
      return true;
    }
    await tx.query('UPDATE sense.event_outbox SET published_at=now() WHERE msg_id=$1', [item.msg_id]);
    return true;
  });
}

export function replayDead(db: Database, msgId: string, org?: string) {
  return db.transaction((tx) =>
    tx.query(
      `UPDATE sense.event_outbox SET attempts=0,dead=false,next_at=now()
    WHERE msg_id=$1 AND dead AND published_at IS NULL AND ($2::text IS NULL OR payload->>'org'=$2)
    RETURNING msg_id`,
      [msgId, org ?? null],
    ),
  );
}

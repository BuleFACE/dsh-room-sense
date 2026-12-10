import { createHash } from 'node:crypto';
import type { Config } from './config.js';
import type { Database, Sql } from './db.js';
import { score } from './attention.js';
import { recordTopic } from './topics.js';
import { TransactionConflict, type MatrixEvent, type MatrixTransaction } from '../../gateway/src/http.js';
import { parseMatrixAttachments } from '../../gateway/src/files.js';

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((key) => [key, v[key]]),
        )
      : v,
  );
}
function id(value: unknown) {
  return typeof value === 'string' && value.length && !value.includes('\0') ? value : null;
}

export function createInbox(
  db: Database,
  config: Config,
  client?: { agent: string; eligible: ReadonlySet<string> },
) {
  const { org, registration, rooms } = config;
  const robots = new Set(Object.values(rooms).flatMap((r) => r.agents));

  async function isolate(tx: Sql, reason: string, digest: string) {
    await tx.query(
      'INSERT INTO sense.quarantine(org,reason,digest) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [org, reason, digest],
    );
    console.warn('[sense] quarantined', reason, digest);
  }

  async function ingest(tx: Sql, e: MatrixEvent, channel: 'as' | 'device') {
    const room = e && Object.hasOwn(rooms, e.room_id) ? rooms[e.room_id] : undefined;
    if (
      !room ||
      !id(e.event_id) ||
      !id(e.sender) ||
      !id(e.type) ||
      !e.content ||
      typeof e.content !== 'object' ||
      Array.isArray(e.content) ||
      JSON.stringify(e).includes('\\u0000')
    ) {
      return isolate(tx, room ? 'invalid_event' : 'room_not_authorized', hash(canonical(e)));
    }
    const key = [org, e.room_id, e.event_id];
    if (room.directMember && e.sender !== room.directMember && !room.agents.includes(e.sender))
      return isolate(tx, 'direct_member_mismatch', hash(canonical(e)));
    const clear = e.type !== 'm.room.encrypted';
    if (room.encrypted && channel === 'as' && e.type === 'm.room.message') {
      return isolate(tx, 'device_required', hash(canonical(e)));
    }
    const content = e.content;
    // No external key store is configured in observation mode.
    // Quarantine encrypted file descriptors rather than persisting their inline key material.
    if (
      content.file ||
      (content.info as Record<string, unknown> | undefined)?.thumbnail_file ||
      (content['m.new_content'] as Record<string, unknown> | undefined)?.file
    ) {
      return isolate(tx, 'key_store_required', hash(canonical(e)));
    }
    const rel = content['m.relates_to'] as Record<string, unknown> | undefined;
    const target = id(rel?.event_id);
    const thread = rel?.rel_type === 'm.thread' ? target : null;
    const reply = id((rel?.['m.in_reply_to'] as Record<string, unknown>)?.event_id);
    const replaces = rel?.rel_type === 'm.replace' ? target : null;
    const redacts =
      e.type === 'm.room.redaction' ? id(content.redacts ?? (e as { redacts?: unknown }).redacts) : null;
    if (redacts) {
      const ref = [org, e.room_id, redacts];
      await tx.query(
        'UPDATE sense.room_event SET removed=true,content=NULL WHERE org=$1 AND room=$2 AND edit_source=$3',
        ref,
      );
      await tx.query('INSERT INTO sense.tombstone VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', ref);
      // Release the surviving inputs of an unstarted batch. In-flight work is fenced
      // by validSources and must never create another submission.
      const released = await tx.query<{ id: string }>(
        `UPDATE sense.work w SET state='blocked',reason='withdrawn'
         WHERE w.org=$1 AND w.room=$2 AND w.state='queued' AND w.owner IS NULL AND w.lease IS NULL
         AND NOT EXISTS(SELECT FROM sense.agent_run a WHERE a.request_id=w.request_id)
         AND w.id IN (SELECT work_id FROM sense.event_route WHERE org=$1 AND room=$2 AND id=$3)
         RETURNING w.id`,
        ref,
      );
      for (const row of released.rows)
        await tx.query(
          'UPDATE sense.event_route r SET work_id=NULL,deadline=least(r.deadline,w.deadline) FROM sense.work w WHERE r.work_id=w.id AND w.id=$1',
          [row.id],
        );
      await tx.query(
        `UPDATE sense.room_attachment SET withdrawn=true,mxc=NULL,name='',encryption=NULL
        WHERE org=$1 AND room=$2 AND event_id=$3`,
        ref,
      );
      await tx.query(
        "UPDATE sense.event_route SET decision='withdrawn' WHERE org=$1 AND room=$2 AND id=$3",
        ref,
      );
      await tx.query(
        `UPDATE sense.room_event SET removed=true,content=NULL,attachments='[]'
        WHERE org=$1 AND room=$2 AND id=$3`,
        ref,
      );
    }
    const { rows } = await tx.query<{ revision: number }>(
      `INSERT INTO sense.room_event AS prev
      (org,room,id,sender,kind,origin_ts,channel,level,decrypted,thread_root,reply_to,replaces,content,attachments)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14
      WHERE NOT EXISTS (SELECT FROM sense.tombstone WHERE org=$1 AND room=$2 AND id=$3)
      ON CONFLICT(org,room,id) DO UPDATE SET
        kind=excluded.kind,channel=excluded.channel,decrypted=true,content=excluded.content,
        attachments=excluded.attachments,thread_root=excluded.thread_root,reply_to=excluded.reply_to,
        replaces=excluded.replaces, revision=prev.revision+1
      WHERE NOT prev.removed AND NOT prev.decrypted AND excluded.decrypted AND prev.sender=excluded.sender
      RETURNING revision`,
      [
        ...key,
        e.sender,
        e.type,
        Number.isSafeInteger(e.origin_server_ts) ? e.origin_server_ts : null,
        channel,
        room.level,
        clear,
        thread,
        reply,
        replaces,
        JSON.stringify(content),
        JSON.stringify(parseMatrixAttachments(content)),
      ],
    );
    const saved = rows[0];
    if (!saved) {
      if (client && e.type === 'm.room.message' && !replaces) {
        const old = await tx.query<{ revision: number }>(
          'SELECT revision FROM sense.room_event WHERE org=$1 AND room=$2 AND id=$3 AND NOT removed AND revision=1',
          key,
        );
        if (old.rows.length) {
          await logAttention(1);
          await publish(tx, 1);
        }
      }
      return;
    }
    const replacement = content['m.new_content'] as Record<string, unknown> | undefined;
    if (
      replaces &&
      e.type === 'm.room.message' &&
      replacement?.msgtype === 'm.text' &&
      typeof replacement.body === 'string' &&
      replacement.body.trim() &&
      !replacement.url &&
      !replacement.file
    ) {
      // Only replace unsent same-author text. Preserve the original thread, routing identity and deadline.
      const original = [org, e.room_id, replaces, e.sender];
      const {
        rows: [prev],
      } = await tx.query<{
        revision: number;
        channel: string;
        content: Record<string, unknown>;
        created_at: Date;
      }>(
        `SELECT e.revision,e.channel,e.content,o.created_at FROM sense.room_event e
        JOIN sense.event_outbox o ON o.payload->>'org'=e.org AND o.payload->>'event_id'=e.id AND o.payload->>'room_key'=$5 AND (o.payload->>'revision')::int=e.revision
        WHERE e.org=$1 AND e.room=$2 AND e.id=$3 AND e.sender=$4 AND e.kind='m.room.message' AND e.content->>'msgtype'='m.text'
        AND e.replaces IS NULL AND NOT e.removed AND e.attachments='[]' AND o.created_at>now()-interval '20 seconds'
        AND NOT EXISTS(SELECT FROM sense.event_route r JOIN sense.work w ON w.id=r.work_id WHERE r.org=e.org AND r.room=e.room AND r.id=e.id AND r.revision=e.revision AND (w.state<>'queued' OR w.owner IS NOT NULL))
        FOR UPDATE OF e`,
        [...original, hash(e.room_id).slice(0, 16)],
      );
      if (prev) {
        const revision = prev.revision + 1;
        const updated = { ...prev.content, body: replacement.body };
        const released = await tx.query<{ id: string }>(
          `UPDATE sense.work SET state='blocked',reason='superseded' WHERE state='queued' AND owner IS NULL AND id IN
          (SELECT work_id FROM sense.event_route WHERE org=$1 AND room=$2 AND id=$3 AND revision=$4) RETURNING id`,
          [...original.slice(0, 3), prev.revision],
        );
        for (const row of released.rows)
          await tx.query('UPDATE sense.event_route SET work_id=NULL WHERE work_id=$1', [row.id]);
        await tx.query(
          "UPDATE sense.room_event SET kind='sense.edit',replaces=NULL,content=NULL WHERE org=$1 AND room=$2 AND id=$3",
          key,
        );
        await tx.query(
          'UPDATE sense.room_event SET content=$4,revision=$5,edit_source=$6 WHERE org=$1 AND room=$2 AND id=$3',
          [...original.slice(0, 3), JSON.stringify(updated), revision, e.event_id],
        );
        await tx.query(
          "UPDATE sense.event_route SET decision='superseded' WHERE org=$1 AND room=$2 AND id=$3",
          original.slice(0, 3),
        );
        for (const a of score(room, robots, e.sender, updated, !!client).filter(
          (a) => !client || a.agent === client.agent,
        ))
          await tx.query(
            'INSERT INTO sense.attention_log(org,room,id,revision,agent,score,reason) VALUES($1,$2,$3,$4,$5,$6,$7)',
            [...original.slice(0, 3), revision, a.agent, a.score, a.reason],
          );
        const room_key = hash(e.room_id).slice(0, 16);
        const subject = ['dsh', 'org', org, 'room', room_key, room.level, 'event'].join('.');
        const payload = {
          ...(client ? { client_agent: client.agent, eligible: false } : {}),
          org,
          room_key,
          event_id: replaces,
          classification: room.level,
          channel: prev.channel,
          revision,
          decrypted: true,
        };
        await tx.query(
          'INSERT INTO sense.event_outbox(msg_id,subject,payload,created_at) VALUES($1,$2,$3,$4)',
          [
            hash(JSON.stringify([org, e.room_id, replaces, prev.channel, revision, subject])),
            subject,
            JSON.stringify(payload),
            prev.created_at,
          ],
        );
        return;
      }
    }
    for (const [ordinal, file] of parseMatrixAttachments(content).entries()) {
      await tx.query(
        `INSERT INTO sense.room_attachment(org,room,event_id,ordinal,file_id,revision,name,mxc,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '24 hours') ON CONFLICT DO NOTHING`,
        [
          ...key,
          ordinal,
          hash(JSON.stringify([...key, ordinal, saved.revision])),
          saved.revision,
          file.name ?? '',
          file.uri,
        ],
      );
    }
    if (replaces)
      await tx.query(
        `UPDATE sense.event_route r SET decision='superseded'
      FROM sense.room_event e WHERE (e.org,e.room,e.id)=(r.org,r.room,r.id)
      AND e.org=$1 AND e.room=$2 AND e.id=$3 AND e.sender=$4 AND NOT e.removed`,
        [org, e.room_id, replaces, e.sender],
      );
    if (e.type === 'm.room.message' && !replaces) {
      if (
        !robots.has(e.sender) &&
        content.msgtype === 'm.text' &&
        typeof content.body === 'string' &&
        !content.url
      )
        await recordTopic(tx, org, e.room_id, thread, e.event_id, content.body);
      await logAttention(saved.revision);
    }
    async function logAttention(revision: number) {
      if (!room) throw Error('missing room');
      for (const a of score(room, robots, e.sender, content, !!client)) {
        if (client && a.agent !== client.agent) continue;
        await tx.query(
          'INSERT INTO sense.attention_log(org,room,id,revision,agent,score,reason) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
          [...key, revision, a.agent, a.score, a.reason],
        );
      }
    }
    await publish(tx, saved.revision);
    async function publish(tx: Sql, revision: number) {
      if (!room) throw Error('missing room');
      const roomKey = hash(e.room_id).slice(0, 16);
      const subject = ['dsh', 'org', org, 'room', roomKey, room.level, 'event'].join('.');
      const payload = {
        ...(client
          ? {
              client_agent: client.agent,
              eligible: client.eligible.has(JSON.stringify([e.room_id, e.event_id])),
            }
          : {}),
        org,
        room_key: roomKey,
        event_id: e.event_id,
        classification: room.level,
        channel,
        revision,
        decrypted: clear,
      };
      await tx.query('INSERT INTO sense.event_outbox(msg_id,subject,payload) VALUES ($1,$2,$3)', [
        hash(JSON.stringify([...key, channel, revision, subject, ...(client ? [client.agent] : [])])),
        subject,
        JSON.stringify(payload),
      ]);
    }
  }

  return async (
    txn: string,
    events: readonly MatrixEvent[],
    body: MatrixTransaction,
    channel: 'as' | 'device' = 'as',
    checkpoint?: (tx: Sql) => Promise<void>,
  ) => {
    const digest = hash(canonical(body));
    const conflict = await db.transaction(async (tx) => {
      // Serialize AS and device writes, including redaction-before-original races (T1).
      await tx.query('LOCK TABLE sense.matrix_transaction IN SHARE ROW EXCLUSIVE MODE');
      const args = [org, channel + ':' + registration, txn];
      const { rows } = await tx.query(
        'SELECT hash FROM sense.matrix_transaction WHERE org=$1 AND registration=$2 AND txn=$3',
        args,
      );
      if (rows[0]) {
        if (rows[0].hash === digest) return false;
        await isolate(tx, 'txn_conflict', digest);
        return true;
      }
      await tx.query('INSERT INTO sense.matrix_transaction(org,registration,txn,hash) VALUES ($1,$2,$3,$4)', [
        ...args,
        digest,
      ]);
      for (const event of events) await ingest(tx, event, channel);
      const ephemeral = (body as { ephemeral?: unknown }).ephemeral;
      if ((channel === 'as' || client) && Array.isArray(ephemeral))
        for (const entry of ephemeral) {
          if (
            entry?.type !== 'm.typing' ||
            !Object.hasOwn(rooms, entry.room_id) ||
            !Array.isArray(entry.content?.user_ids)
          )
            continue;
          const typing = entry.content.user_ids.some(
            (user: unknown) => typeof user === 'string' && !robots.has(user),
          );
          await tx.query(
            `INSERT INTO sense.room_control(org,room,typing_until) VALUES ($1,$2,CASE WHEN $3 THEN now()+interval '20 seconds' ELSE NULL END)
         ON CONFLICT(org,room) DO UPDATE SET typing_until=excluded.typing_until`,
            [org, entry.room_id, typing],
          );
        }
      if (checkpoint) await checkpoint(tx);
      return false;
    });
    if (conflict) throw new TransactionConflict();
  };
}

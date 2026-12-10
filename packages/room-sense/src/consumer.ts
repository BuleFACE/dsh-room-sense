import { AckPolicy, nanos, type NatsConnection } from 'nats';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from './config.js';
import type { Database, Sql } from './db.js';
import { policyFor } from './governor.js';
import { hash } from './inbox.js';
import { triggerKey } from './runtime.js';

export interface Reference {
  subject: string;
  data: Uint8Array;
  msgId: string;
}
interface Delivery extends Reference {
  ack(): void;
  retry(): void;
}

export function subjects(config: Config) {
  const map = new Map<string, string>();
  for (const [id, room] of Object.entries(config.rooms)) {
    const key = hash(id).slice(0, 16);
    const subject = ['dsh', 'org', config.org, 'room', key, room.level, 'event'].join('.');
    if (map.has(subject)) throw Error('room key collision');
    map.set(subject, id);
  }
  return map;
}

async function quarantine(tx: Sql, org: string, m: Reference, reason: string) {
  const digest = hash(JSON.stringify([m.subject, m.msgId, Buffer.from(m.data).toString('base64')]));
  await tx.query('INSERT INTO sense.quarantine(org,reason,digest) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [
    org,
    reason,
    digest,
  ]);
  console.warn('[sense] isolated bus reference', reason, digest);
  return 'isolated';
}

export function createRouter(db: Database, cfg: Config) {
  const bySubject = subjects(cfg);
  const org = cfg.org;
  const robots = new Set(Object.values(cfg.rooms).flatMap((r) => r.agents));
  return (message: Reference) =>
    db.transaction(async (tx) => {
      const { subject, data, msgId } = message;
      const room = bySubject.get(subject);
      if (!room || !/^[a-f0-9]{64}$/.test(msgId) || data.length > 8192)
        return quarantine(tx, org, message, 'invalid_route');
      // Compare the reference with the original outbox row, never trust routing or scores from the wire.
      // The publish acknowledgement may still be in flight when this subscription receives it.
      const {
        rows: [record],
      } = await tx.query<{
        payload: {
          event_id: string;
          revision: number;
          decrypted: boolean;
          channel: string;
          client_agent?: string;
          eligible?: boolean;
        };
      }>("SELECT payload FROM sense.event_outbox WHERE msg_id=$1 AND subject=$2 AND payload->>'org'=$3", [
        msgId,
        subject,
        org,
      ]);
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
      } catch {
        return quarantine(tx, org, message, 'invalid_reference');
      }
      if (
        !record ||
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        Object.keys(parsed).length !== Object.keys(record.payload).length ||
        Object.entries(record.payload).some(
          ([key, value]) => (parsed as Record<string, unknown>)[key] !== value,
        )
      )
        return quarantine(tx, org, message, 'unverified_reference');

      const { event_id: id, revision } = record.payload;
      // Share the T1 ingestion lock to serialize receipt creation with edits and tombstones.
      await tx.query('LOCK TABLE sense.matrix_transaction IN SHARE MODE');
      const inserted = await tx.query(
        `INSERT INTO sense.consume_receipt(msg_id,org,outcome)
      VALUES($1,$2,'observed') ON CONFLICT DO NOTHING RETURNING msg_id`,
        [msgId, org],
      );
      if (!inserted.rows.length) return 'duplicate';
      const {
        rows: [event],
      } = await tx.query<{
        revision: number;
        thread_root: string | null;
        removed: boolean;
        edited: boolean;
        kind: string;
        level: string;
        sender: string;
        decrypted: boolean;
        channel: string;
        deadline: Date | null;
        expired: boolean;
      }>(
        `
      SELECT e.revision,e.thread_root,e.removed,e.kind,e.level,e.sender,e.decrypted,e.channel,
        EXISTS(SELECT FROM sense.room_event x WHERE x.org=e.org AND x.room=e.room AND x.replaces=e.id
          AND x.sender=e.sender AND NOT x.removed) AS edited,
        o.created_at+interval '20 seconds' AS deadline,
        (o.created_at IS NULL OR o.created_at+interval '20 seconds'<=clock_timestamp()) AS expired
      FROM sense.room_event e CROSS JOIN sense.event_outbox o
      WHERE e.org=$1 AND e.room=$2 AND e.id=$3 AND o.msg_id=$4`,
        [org, room, id, msgId],
      );
      const policy = cfg.rooms[room]!;
      let outcome = 'observed';
      if (!event || event.revision !== revision || event.channel !== record.payload.channel)
        outcome = 'stale';
      else if (event.removed) outcome = 'withdrawn';
      else if (event.edited) outcome = 'superseded';
      else if (!event.decrypted || event.kind !== 'm.room.message') outcome = 'non_message';
      else if (event.level !== policy.level || (policy.encrypted && event.channel !== 'device'))
        outcome = 'denied';
      else if (robots.has(event.sender)) outcome = 'echo';
      else if (record.payload.client_agent && record.payload.eligible !== true) outcome = 'observed';
      else {
        const { threshold } = await policyFor(tx, { org, room });
        const { rows } = await tx.query<{ agent: string; reason: string; score: number }>(
          `SELECT agent,reason,
        coalesce(soft_score,score) AS score FROM sense.attention_log
        WHERE org=$1 AND room=$2 AND id=$3 AND revision=$4`,
          [org, room, id, revision],
        );
        for (const { agent, reason, score } of rows) {
          if (
            !policy.agents.includes(agent) ||
            (record.payload.client_agent && agent !== record.payload.client_agent)
          )
            continue;
          const selected =
            reason === 'mention' ||
            (reason !== 'other_target' && score >= (reason === 'claim_candidate' ? 0.55 : threshold));
          const decision = !selected
            ? 'silent'
            : event.expired
              ? 'expired'
              : reason === 'mention'
                ? 'explicit'
                : 'candidate';
          const key = triggerKey({ org, room, thread: event.thread_root, agent, sources: [[id, revision]] });
          await tx.query(
            `INSERT INTO sense.event_route(org,room,id,revision,agent,trigger_key,decision,msg_id,deadline)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
            [org, room, id, revision, agent, key, decision, msgId, event.deadline],
          );
        }
      }
      await tx.query('UPDATE sense.consume_receipt SET outcome=$2 WHERE msg_id=$1', [msgId, outcome]);
      return outcome;
    });
}

export async function handleDelivery(route: ReturnType<typeof createRouter>, message: Delivery) {
  try {
    await route(message);
  } catch {
    message.retry();
    return false;
  }
  message.ack();
  return true;
}

export async function consumeEvents(
  nc: NatsConnection,
  db: Database,
  cfg: Config,
  durable: string,
  signal: AbortSignal,
) {
  const route = createRouter(db, cfg);
  const expected = [...subjects(cfg).keys()].sort();
  while (!signal.aborted && !nc.isClosed()) {
    try {
      // Bind only to a pre-provisioned consumer. Do not change shared stream ACLs or filters.
      const consumer = await nc.jetstream().consumers.get('ORG_EVENTS', durable);
      const { config: c } = await consumer.info();
      const filters = c.filter_subjects ?? (c.filter_subject ? [c.filter_subject] : []);
      if (
        c.durable_name !== durable ||
        c.deliver_subject ||
        c.ack_policy !== AckPolicy.Explicit ||
        c.ack_wait !== nanos(30000) ||
        c.max_deliver !== 5 ||
        JSON.stringify([...filters].sort()) !== JSON.stringify(expected)
      )
        throw Error('unexpected durable policy');
      while (!signal.aborted && !nc.isClosed()) {
        const msg = await consumer.next({ expires: 2000 });
        if (signal.aborted) {
          msg?.nak();
          break;
        }
        if (!msg) continue;
        const ok = await handleDelivery(route, {
          subject: msg.subject,
          data: msg.data,
          msgId: msg.headers?.get('Nats-Msg-Id') ?? '',
          ack: () => msg.ack(),
          retry: () => {
            console.error('[sense] event transaction failed', msg.seq, msg.info.deliveryCount);
            if (msg.info.deliveryCount < 5) msg.nak(1000);
          },
        });
        if (!ok && msg.info.deliveryCount >= 5) {
          const id = msg.headers?.get('Nats-Msg-Id') ?? '';
          console.error('[sense] delivery exhausted', msg.seq, /^[a-f0-9]{64}$/.test(id) ? id : 'invalid id');
          await db.transaction((tx) =>
            quarantine(
              tx,
              cfg.org,
              { subject: msg.subject, data: msg.data, msgId: id },
              'delivery_exhausted',
            ),
          );
          msg.term();
        }
      }
    } catch {
      if (signal.aborted || nc.isClosed()) break;
      console.error('[sense] check ORG_EVENTS durable policy and connectivity');
      await delay(2000);
    }
  }
}

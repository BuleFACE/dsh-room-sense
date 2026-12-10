import type { Database, Sql } from './db.js';
import { triggerKey } from './runtime.js';
import { hash } from './inbox.js';

export type Work = {
  id: string;
  org: string;
  room: string;
  thread: string | null;
  agent: string;
  sender: string;
  sources: [string, number][];
  proactive: boolean;
  score: number;
  deadline: Date;
  state: string;
  request_id: string;
  task_id: string | null;
  lease: string | null;
  claim: boolean;
  action: string;
  auth_version: string | null;
  attempts: number;
  file_ids: string[];
  context_ids: string[];
  owner: string | null;
  followup: boolean;
  degraded: boolean;
  remote_quotes: [string, string][];
  context_versions: [string, number][];
  local_reply: string | null;
  segment_delay: number;
};
type Row = {
  room: string;
  agent: string;
  thread: string | null;
  sender: string;
  id: string;
  revision: number;
  decision: string;
  score: number;
  deadline: Date;
  reason: string;
  at: Date;
  received_at: Date;
};
export const scoped = (tx: Sql): Database => ({ transaction: (fn) => fn(tx) });

// Freeze a batch only after the short-message window closes. All bindings survive a restart.
export async function plan(db: Database, org: string, now = new Date(), rooms?: string[]) {
  return db.transaction(async (tx) => {
    await tx.query('LOCK TABLE sense.event_route IN SHARE ROW EXCLUSIVE MODE');
    await tx.query(
      `UPDATE sense.event_route SET decision='expired' WHERE org=$1 AND work_id IS NULL
    AND decision IN ('candidate','explicit') AND deadline<=$2`,
      [org, now],
    );
    const { rows } = await tx.query<Row>(
      `SELECT r.room,r.id,r.revision,r.agent,e.sender,e.thread_root AS thread,
    e.received_at,r.decision,r.deadline,a.reason,coalesce(a.soft_score,a.score) AS score,o.created_at AS at
    FROM sense.event_route r JOIN sense.room_event e USING(org,room,id,revision)
    JOIN sense.attention_log a USING(org,room,id,revision,agent)
    JOIN sense.event_outbox o ON o.msg_id=r.msg_id
    WHERE r.org=$1 AND ($3::text[] IS NULL OR r.room=ANY($3::text[])) AND r.work_id IS NULL AND r.decision IN ('candidate','explicit','silent')
    AND r.deadline>$2 AND NOT e.removed AND e.decrypted AND e.replaces IS NULL
    AND a.reason<>'other_target' ORDER BY e.stream_order,score DESC,r.agent`,
      [org, now, rooms ?? null],
    );
    const buckets = new Map<string, Row[][]>();
    const winners = new Set<string>();
    for (const row of rows) {
      const ref = JSON.stringify([row.room, row.id]);
      if (row.decision === 'candidate') {
        if (
          winners.has(ref) ||
          (
            await tx.query(
              "SELECT 1 FROM sense.event_route WHERE org=$1 AND room=$2 AND id=$3 AND revision=$4 AND decision='candidate' AND work_id IS NOT NULL LIMIT 1",
              [org, row.room, row.id, row.revision],
            )
          ).rows.length
        ) {
          await tx.query(
            `UPDATE sense.event_route SET decision='competing_target'
          WHERE org=$1 AND room=$2 AND id=$3 AND revision=$4 AND agent=$5`,
            [org, row.room, row.id, row.revision, row.agent],
          );
          continue;
        }
        winners.add(ref);
      }
      const key = JSON.stringify([row.room, row.thread, row.agent, row.sender]);
      const groups = buckets.get(key) ?? [];
      const last = groups.at(-1);
      // Extend a live burst only until the hard cap. A late planner must not join separate bursts.
      if (
        !last ||
        last.length >= 8 ||
        row.at.getTime() - last[0]!.at.getTime() > 1200 ||
        row.at.getTime() - last.at(-1)!.at.getTime() > 750
      )
        groups.push([row]);
      else last.push(row);
      buckets.set(key, groups);
    }
    const jobs: string[] = [];
    for (const groups of buckets.values())
      for (const batch of groups) {
        const first = batch[0]!;
        const flushAt = Math.min(first.at.getTime() + 1200, batch.at(-1)!.at.getTime() + 750);
        if (now.getTime() < flushAt || !batch.some((r) => r.decision !== 'silent')) continue;
        const sources: [string, number][] = batch.map((r) => [r.id, r.revision]);
        const id = triggerKey({ ...first, org, sources });
        const proactive = !batch.some((r) => r.decision === 'explicit');
        const request = hash(JSON.stringify([org, id, first.agent]));
        // Only a verified reply to a prior agent delivery or task receipt can continue a task.
        const linked = await tx.query<{ task_id: string }>(
          `SELECT DISTINCT coalesce(c.id,p.task_id,p.id) AS task_id FROM sense.room_event e
          LEFT JOIN sense.sent_part sp ON sp.event_id=e.reply_to
          LEFT JOIN sense.work p ON p.id=sp.work_id AND p.org=e.org AND p.room=e.room AND p.agent=$4 AND p.thread IS NOT DISTINCT FROM e.thread_root AND p.state='sent'
          LEFT JOIN sense.task_card c ON c.org=e.org AND c.room=e.room AND c.agent=$4 AND (c.claim_event=e.reply_to OR c.progress ? e.reply_to)
          WHERE e.org=$1 AND e.room=$2 AND e.id=ANY($3::text[]) AND e.reply_to IS NOT NULL AND (p.id IS NOT NULL OR c.id IS NOT NULL)`,
          [org, first.room, sources.map((x) => x[0]), first.agent],
        );
        const taskId = linked.rows[0]?.task_id ?? id;
        await tx.query(
          `INSERT INTO sense.work(id,org,room,thread,agent,sender,sources,proactive,score,deadline,request_id,claim,task_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            id,
            org,
            first.room,
            first.thread,
            first.agent,
            first.sender,
            JSON.stringify(sources),
            proactive,
            Math.max(...batch.map((x) => x.score)),
            first.deadline,
            request,
            taskId === id && batch.some((r) => r.reason === 'claim_candidate'),
            taskId,
          ],
        );
        if (linked.rows.length > 1)
          await tx.query("UPDATE sense.work SET state='blocked',reason='ambiguous_task' WHERE id=$1", [id]);
        if (proactive)
          await tx.query(
            "UPDATE sense.work SET due=greatest(due,$2::timestamptz+interval '15 seconds') WHERE id=$1",
            [id, batch.at(-1)!.received_at],
          );
        for (const row of batch)
          await tx.query(
            `UPDATE sense.event_route SET work_id=$6
      WHERE org=$1 AND room=$2 AND id=$3 AND revision=$4 AND agent=$5`,
            [org, row.room, row.id, row.revision, row.agent, id],
          );
        jobs.push(id);
      }
    return jobs;
  });
}

export async function loadWork(db: Database, org: string, id: string) {
  const {
    rows: [job],
  } = await db.transaction((tx) =>
    tx.query<Work>('SELECT * FROM sense.work WHERE org=$1 AND id=$2', [org, id]),
  );
  if (!job) throw Error('work unavailable');
  return job;
}

export async function validSources(tx: Sql, w: Work, levels: string[]) {
  const { rows } = await tx.query(
    `SELECT e.id FROM sense.event_route r JOIN sense.room_event e USING(org,room,id,revision)
   WHERE r.work_id=$1 AND r.org=$2 AND r.room=$3 AND r.agent=$4 AND NOT e.removed AND e.decrypted
   AND e.level=ANY($5::text[]) AND e.sender=$6 AND e.thread_root IS NOT DISTINCT FROM $7
   AND NOT EXISTS(SELECT FROM sense.room_event x WHERE x.org=e.org AND x.room=e.room AND x.sender=e.sender AND x.replaces=e.id AND NOT x.removed)
   AND r.decision IN ('candidate','explicit','silent')`,
    [w.id, w.org, w.room, w.agent, levels, w.sender, w.thread],
  );
  return rows.length === w.sources.length;
}

export async function block(db: Database, w: Work, reason: string) {
  return db.transaction(async (tx) => {
    const changed = await tx.query(
      `UPDATE sense.work SET state='blocked',reason=$2
    WHERE id=$1 AND owner IS NOT DISTINCT FROM $3 AND state NOT IN ('sent','blocked') RETURNING lease`,
      [w.id, reason, w.owner],
    );
    if (!changed.rows.length) return;
    await tx.query(
      "UPDATE sense.agent_run SET cancelled=true,partial='',remote_stop='pending',stop_reason=$2,stopped_at=now() WHERE request_id=$1 AND status IN ('running','submitting','unknown','frozen')",
      [w.request_id, reason],
    );
    await tx.query(
      "UPDATE sense.outbound_delivery SET status='cancelled',body='' WHERE request_id=$1 AND status='held'",
      [w.request_id],
    );
    await tx.query(
      "UPDATE sense.task_card SET status='cancelled',cancel_reason=$4,updated_at=now() WHERE org=$1 AND room=$2 AND id=$3 AND status='pending'",
      [w.org, w.room, w.id, reason],
    );
    await tx.query('UPDATE sense.speak_lease SET expires_at=now() WHERE org=$1 AND room=$2 AND version=$3', [
      w.org,
      w.room,
      changed.rows[0]?.lease,
    ]);
    await tx.query("INSERT INTO sense.operation_log(org,room,kind,ref,outcome) VALUES($1,$2,'work',$3,$4)", [
      w.org,
      w.room,
      w.id,
      reason,
    ]);
  });
}

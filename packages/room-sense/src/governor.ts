import type { Database, Sql } from './db.js';

interface Identity {
  org: string;
  room: string;
  agent: string;
}
export interface Intent extends Identity {
  authorized: boolean;
  observing: boolean;
  cancelled: boolean;
  typing: boolean;
  quiet?: boolean;
  proactive: boolean;
  score: number;
  budgetAvailable: boolean;
  claim?: { id: string; title: string; refs: string[] };
}
const key = (i: Identity) => [i.org, i.room, i.agent];

function deny(i: Intent, threshold: number) {
  if (!i.authorized || i.observing || i.cancelled) return 'blocked';
  if (
    i.claim &&
    (!i.claim.id.trim() ||
      !i.claim.title.trim() ||
      !i.claim.refs.length ||
      i.claim.refs.some((r) => !r.trim()))
  )
    return 'invalid_task';
  if (!i.proactive) return;
  if (!Number.isFinite(i.score) || i.score < (i.claim ? 0.55 : threshold)) return 'value';
  if (i.typing) return 'typing_block';
  if (i.quiet) return 'quiet_window';
  if (!i.budgetAvailable) return 'budget';
}

// T1: serialize lease allocation, quota checks and provisional claims.
export async function reserve(db: Database, i: Intent) {
  return db.transaction(async (tx) => {
    await tx.query('LOCK TABLE sense.speak_lease IN SHARE ROW EXCLUSIVE MODE');
    const policy = await policyFor(tx, i);
    const reason = deny(i, policy.threshold);
    if (reason) return { reason };
    const {
      rows: [counts],
    } = await tx.query(
      `SELECT
      count(*) FILTER (WHERE agent=$3 AND sent_at>now()-interval '5 minutes') AS recent,
      count(*) FILTER (WHERE proactive) AS room_count,
      count(*) FILTER (WHERE proactive AND agent=$3) AS agent_count
      FROM sense.speech WHERE org=$1 AND room=$2 AND sent_at>now()-interval '1 hour'`,
      key(i),
    );
    if (i.proactive && Number(counts?.recent) > 0) return { reason: 'cooldown' };
    if (i.proactive && (Number(counts?.room_count) >= policy.quota || Number(counts?.agent_count) >= 1))
      return { reason: 'quota' };
    const {
      rows: [lease],
    } = await tx.query<{ version: string }>(
      `INSERT INTO sense.speak_lease AS l
      VALUES ($1,$2,$3,1,now()+interval '600 seconds',$4,$5)
      ON CONFLICT(org,room) DO UPDATE SET agent=excluded.agent,version=l.version+1,expires_at=excluded.expires_at
        ,claim_id=excluded.claim_id,proactive=excluded.proactive
      WHERE l.expires_at<=now() RETURNING version`,
      [...key(i), i.claim?.id ?? null, i.proactive],
    );
    if (!lease) return { reason: 'lease_denied' };
    if (i.claim)
      await tx.query(
        `INSERT INTO sense.task_card(org,room,agent,id,title,refs)
      VALUES ($1,$2,$3,$4,$5,$6)`,
        [...key(i), i.claim.id, i.claim.title, JSON.stringify(i.claim.refs)],
      );
    return { version: String(lease.version) };
  });
}

async function owns(tx: Sql, i: Intent, version: string) {
  const { rows } = await tx.query(
    `SELECT 1 FROM sense.speak_lease WHERE org=$1 AND room=$2 AND agent=$3
    AND version=$4 AND expires_at>clock_timestamp() AND claim_id IS NOT DISTINCT FROM $5 AND proactive=$6
    FOR UPDATE`,
    [...key(i), version, i.claim?.id ?? null, i.proactive],
  );
  return rows.length === 1;
}
export async function policyFor(tx: Sql, i: { org: string; room: string }) {
  const { rows } = await tx.query<{ threshold: number; quota: number }>(
    'SELECT threshold,quota FROM sense.room_policy WHERE org=$1 AND room=$2',
    [i.org, i.room],
  );
  return rows[0] ?? { threshold: 0.62, quota: 3 };
}
export function maySend(db: Database, current: Intent, version: string) {
  return db.transaction(async (tx) => {
    const policy = await policyFor(tx, current);
    if (deny(current, policy.threshold)) return false;
    if (current.proactive) {
      const count = await tx.query(
        `SELECT count(*) AS used FROM sense.speech WHERE org=$1 AND room=$2
        AND proactive AND sent_at>now()-interval '1 hour'`,
        [current.org, current.room],
      );
      if (Number(count.rows[0]?.used) >= policy.quota) return false;
    }
    return owns(tx, current, version);
  });
}

export async function acknowledge(db: Database, i: Intent, version: string, event: string) {
  if (!event.trim()) throw Error('missing Matrix receipt');
  return db.transaction(async (tx) => {
    if (!(await owns(tx, i, version))) throw Error('expired lease');
    if (i.claim) {
      const { rows } = await tx.query(
        `UPDATE sense.task_card SET claim_event=$5,status='claimed',updated_at=now()
        WHERE org=$1 AND room=$2 AND agent=$3 AND id=$4 AND status='pending' RETURNING id`,
        [...key(i), i.claim.id, event],
      );
      if (!rows.length) throw Error('invalid claim');
    }
    await tx.query('INSERT INTO sense.speech(org,room,agent,event,proactive) VALUES ($1,$2,$3,$4,$5)', [
      ...key(i),
      event,
      i.proactive,
    ]);
    await tx.query('UPDATE sense.speak_lease SET expires_at=now() WHERE org=$1 AND room=$2', [i.org, i.room]);
  });
}

export async function updateTask(
  db: Database,
  i: Identity,
  id: string,
  action: 'progress' | 'close' | 'cancel',
  value: string,
) {
  if (!value.trim()) throw Error('missing event or reason');
  const transition = {
    progress: "progress=progress || jsonb_build_array($5::text),status='running'",
    close: "evidence=$5,status='closed'",
    cancel: "cancel_reason=$5,status='cancelled'",
  }[action];
  return db.transaction(async (tx) => {
    const { rows } = await tx.query(
      `UPDATE sense.task_card SET ${transition},updated_at=now()
      WHERE org=$1 AND room=$2 AND agent=$3 AND id=$4 AND status IN ('claimed','running')
      RETURNING status`,
      [...key(i), id, value],
    );
    if (!rows.length) throw Error('invalid transition');
    return rows[0]!.status;
  });
}

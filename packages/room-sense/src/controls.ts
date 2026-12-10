import type { Database, Sql } from './db.js';
import type { Work } from './planner.js';
import type { Grant } from './material.js';
import type { Config } from './config.js';

export async function controls(tx: Sql, org: string, room: string) {
  const {
    rows: [row],
  } = await tx.query<{ paused: boolean; daily_limit: number; used: string; typing: boolean; quiet: boolean }>(
    `SELECT coalesce(c.paused,false) AS paused,coalesce(c.daily_limit,200000) AS daily_limit,
 coalesce(u.tokens,0) AS used,coalesce(c.typing_until>clock_timestamp(),false) AS typing,
 EXISTS(SELECT FROM sense.room_event WHERE org=$1 AND room=$2 AND kind='m.room.message' AND NOT removed AND received_at>clock_timestamp()-interval '15 seconds') AS quiet
 FROM (SELECT 1) x LEFT JOIN sense.room_control c ON c.org=$1 AND c.room=$2
 LEFT JOIN sense.room_usage u ON u.org=$1 AND u.room=$2 AND u.day=(now() AT TIME ZONE 'UTC')::date`,
    [org, room],
  );
  return row!;
}
export async function permissionGate(db: Database, w: Work) {
  const c = await db.transaction((tx) => controls(tx, w.org, w.room));
  if (c.paused) return 'paused';
  const {
    rows: [fence],
  } = await db.transaction((tx) =>
    tx.query<{ stale: boolean; late: boolean }>(
      `SELECT
    coalesce(w.created_at<=c.cutoff OR EXISTS(SELECT FROM sense.event_route r JOIN sense.event_outbox o USING(msg_id) WHERE r.work_id=w.id AND o.created_at<=c.cutoff),false) AS stale,
    NOT w.followup AND NOT w.proactive AND w.deadline<=clock_timestamp() AND NOT EXISTS(SELECT FROM sense.sent_part WHERE work_id=w.id) AS late
    FROM sense.work w LEFT JOIN sense.room_control c USING(org,room) WHERE w.id=$1 AND w.org=$2`,
      [w.id, w.org],
    ),
  );
  if (!fence || fence.stale) return 'paused';
  if (fence.late) return 'first_response_timeout';
  const meter = await db.transaction((tx) =>
    tx.query<{ reason: string | null }>(
      `SELECT CASE
    WHEN t.status IN ('cancelled','closed') THEN 'task_closed'
    WHEN m.blocked IS NOT NULL THEN m.blocked
    WHEN m.started_at+interval '7200 seconds'<=clock_timestamp() AND w.local_reply IS NULL AND NOT w.followup AND w.state<>'sending' THEN 'task_duration'
    WHEN w.state='queued' AND m.turns>=40 THEN 'task_turns'
    WHEN w.state='queued' AND m.tokens>=c.task_token_limit THEN 'task_tokens' END AS reason
    FROM sense.work w LEFT JOIN sense.room_control c USING(org,room)
    LEFT JOIN sense.task_meter m ON (w.org,w.room,w.agent,w.task_id)=(m.org,m.room,m.agent,m.task_id)
    LEFT JOIN sense.task_card t ON (w.org,w.room,w.agent,w.task_id)=(t.org,t.room,t.agent,t.id) WHERE w.id=$1`,
      [w.id],
    ),
  );
  if (meter.rows[0]?.reason) return meter.rows[0].reason;
  if (!w.proactive) return;
  if (Number(c.used) >= c.daily_limit) return 'budget';
  if (c.typing) return 'typing_block';
  if (c.quiet) return 'quiet_window';
}
export interface Membership {
  requester: string;
  org: string;
  room: string;
  agent: string;
  thread: string | null;
  version: number;
  members: Set<string>;
  agentEvents: Set<string>;
  memberEvents: Set<string>;
  modelLevels: string[];
  audienceLevels: string[];
  actions: Grant['allowedActions'];
  observing: boolean;
}
export function authorizeMember(cfg: Config, w: Work, m: Membership): Grant {
  const room = cfg.rooms[w.room];
  if (
    !room ||
    !room.agents.includes(w.agent) ||
    cfg.org !== w.org ||
    m.org !== w.org ||
    m.agent !== w.agent ||
    m.room !== w.room ||
    m.requester !== w.sender ||
    m.thread !== w.thread ||
    !m.members.has(w.sender) ||
    !m.members.has(w.agent) ||
    !Number.isSafeInteger(m.version) ||
    m.version < 1
  )
    throw Error('invalid membership');
  return {
    org: w.org,
    room: w.room,
    thread: w.thread,
    agent: w.agent,
    requester: w.sender,
    version: m.version,
    visible: new Set(m.memberEvents),
    agentVisible: new Set(m.agentEvents),
    levels: [room.level],
    encrypted: room.encrypted,
    allowedActions: [...m.actions],
    modelAllowed: m.modelLevels.includes(room.level),
    audienceAllowed: m.audienceLevels.includes(room.level),
    observing: m.observing,
    typing: false,
    budgetAvailable: true,
  };
}
export async function resumeReview(db: Database, org: string, room: string, id: string) {
  return db.transaction(async (tx) => {
    const key = [org, room, id];
    const expired = await tx.query(
      `UPDATE sense.work w SET state='blocked',reason='first_response_timeout'
      WHERE org=$1 AND room=$2 AND id=$3 AND state='review' AND owner IS NULL AND deadline<=clock_timestamp()
      AND NOT followup AND lease IS NULL AND NOT EXISTS(SELECT FROM sense.agent_run WHERE request_id=w.request_id) RETURNING id`,
      key,
    );
    if (expired.rows.length) {
      await tx.query(
        "INSERT INTO sense.operation_log(org,room,kind,ref,outcome) VALUES ($1,$2,'work',$3,'first_response_timeout')",
        key,
      );
      return false;
    }
    const locked = await tx.query(
      `SELECT w.id FROM sense.work w LEFT JOIN sense.room_control c USING(org,room)
      WHERE w.org=$1 AND w.room=$2 AND w.id=$3 AND w.state='review' AND w.owner IS NULL AND NOT coalesce(c.paused,false)
      AND (c.cutoff IS NULL OR w.created_at>c.cutoff) AND (w.followup OR w.deadline>clock_timestamp() OR EXISTS(SELECT FROM sense.sent_part WHERE work_id=w.id))
      FOR UPDATE OF w`,
      key,
    );
    if (!locked.rows.length) return false;
    const retry = await tx.query(
      `UPDATE sense.work w SET state='queued',attempts=0,due=now(),reason=NULL
      WHERE org=$1 AND room=$2 AND id=$3 AND lease IS NULL AND local_reply IS NULL AND NOT EXISTS(SELECT FROM sense.agent_run WHERE request_id=w.request_id)
      AND NOT EXISTS(SELECT FROM sense.sent_part WHERE work_id=w.id) RETURNING id`,
      key,
    );
    if (retry.rows.length) {
      await tx.query(
        "INSERT INTO sense.operation_log(org,room,kind,ref,outcome) VALUES ($1,$2,'work',$3,'retry_before_submit')",
        key,
      );
      return true;
    }
    const result = await tx.query(
      `UPDATE sense.work w SET state=CASE WHEN r.status='complete' THEN 'sending' ELSE 'reading' END,
  due=now(),attempts=0,reason=NULL FROM sense.agent_run r WHERE w.org=$1 AND w.room=$2 AND w.id=$3 AND w.state='review' AND w.owner IS NULL
  AND r.org=w.org
  AND w.request_id=r.request_id AND NOT r.cancelled AND r.expires_at>now() AND r.status IN ('submitting','unknown','running','complete')
  AND (w.lease IS NULL OR EXISTS(SELECT FROM sense.speak_lease l WHERE l.org=w.org AND l.room=w.room AND l.agent=w.agent AND l.version=w.lease AND l.expires_at>now()))
  RETURNING w.id`,
      [org, room, id],
    );
    if (!result.rows.length) return false;
    await tx.query(
      "INSERT INTO sense.operation_log(org,room,kind,ref,outcome) VALUES ($1,$2,'work',$3,'resume')",
      [org, room, id],
    );
    return true;
  });
}

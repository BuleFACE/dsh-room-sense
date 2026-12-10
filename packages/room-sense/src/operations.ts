import { randomUUID } from 'node:crypto';
import { controls } from './controls.js';
import type { Database } from './db.js';
import type { Config } from './config.js';
import { hash } from './inbox.js';
import { block, scoped, type Work } from './planner.js';

type Body = Record<string, unknown>;
const string = (x: unknown): x is string =>
  typeof x === 'string' && !!x.trim() && x.length <= 256 && !x.includes('\0');

export async function taskRequest(
  db: Database,
  cfg: Config,
  method: string,
  path: string,
  query: URLSearchParams,
  body: Body,
) {
  const org = cfg.org,
    room = query.get('room') ?? body.room_id,
    agent = query.get('agent') ?? body.agent_id;
  if (
    !string(room) ||
    !Object.hasOwn(cfg.rooms, room) ||
    !string(agent) ||
    !cfg.rooms[room]!.agents.includes(agent)
  )
    return { code: 403 };
  const key = [org, room, agent];
  return db.transaction(async (tx) => {
    if (method === 'GET' && path === '/tasks') {
      const result = await tx.query(
        `SELECT id,status,jsonb_array_length(progress) AS updates,updated_at,claim_event IS NOT NULL AS confirmed
    FROM sense.task_card WHERE org=$1 AND room=$2 AND agent=$3 ORDER BY updated_at DESC,id LIMIT 100`,
        key,
      );
      return { code: 200, data: result.rows };
    }
    if (method !== 'POST') return { code: 405 };
    if (path === '/tasks') {
      const { title, refs } = body;
      if (!string(title) || !Array.isArray(refs) || !refs.length || refs.length > 30 || !refs.every(string))
        return { code: 400 };
      const found = await tx.query(
        `SELECT id FROM sense.room_event WHERE org=$1 AND room=$2 AND id=ANY($3::text[]) AND NOT removed AND decrypted`,
        [org, room, refs],
      );
      if (found.rows.length !== refs.length) return { code: 403 };
      const id = randomUUID();
      await tx.query('INSERT INTO sense.task_card(org,room,agent,id,title,refs) VALUES ($1,$2,$3,$4,$5,$6)', [
        ...key,
        id,
        title,
        JSON.stringify(refs),
      ]);
      await tx.query(
        "INSERT INTO sense.operation_log(org,room,kind,ref,outcome) VALUES($1,$2,'task',$3,'pending')",
        [org, room, id],
      );
      return { code: 201, data: { id, status: 'pending' } };
    }
    const match = /^\/tasks\/([a-z0-9-]+)\/(claim|progress|close|cancel)$/.exec(path);
    if (!match) return { code: 404 };
    const id = match[1]!,
      op = match[2]!;
    const value =
      body[
        (
          {
            claim: 'claim_event_id',
            progress: 'progress_event_id',
            close: 'evidence_event_id',
            cancel: 'reason',
          } as Record<string, string>
        )[op]!
      ];
    if (!string(value)) return { code: 400 };
    const {
      rows: [job],
    } = await tx.query<Work>(
      'SELECT * FROM sense.work WHERE org=$1 AND room=$2 AND agent=$3 AND id=$4 FOR UPDATE',
      [...key, id],
    );
    const {
      rows: [card],
    } = await tx.query<{ status: string; progress: string[]; claim_event: string; evidence: string }>(
      'SELECT * FROM sense.task_card WHERE org=$1 AND room=$2 AND agent=$3 AND id=$4 FOR UPDATE',
      [...key, id],
    );
    if (!card) return { code: 404 };
    if (
      (op === 'progress' && card.progress.includes(value)) ||
      (op === 'claim' && card.claim_event === value) ||
      (op === 'close' && card.evidence === value) ||
      (op === 'cancel' && card.status === 'cancelled')
    )
      return { code: 200, data: { id, status: card.status } };
    if (
      ['closed', 'cancelled'].includes(card.status) ||
      (op === 'claim' && (card.status !== 'pending' || (job && job.state !== 'sent'))) ||
      (card.status === 'pending' && op !== 'claim' && op !== 'cancel')
    )
      return { code: 409 };
    if (op !== 'cancel') {
      const proof = await tx.query(
        `SELECT id FROM sense.room_event WHERE org=$1 AND room=$2 AND sender=$3 AND id=$4
     AND NOT removed AND decrypted AND kind='m.room.message' FOR SHARE`,
        [...key, value],
      );
      if (!proof.rows.length) return { code: 403 };
    }
    const status =
      op === 'claim' ? 'claimed' : op === 'progress' ? 'running' : op === 'close' ? 'closed' : 'cancelled';
    const assignment =
      op === 'claim'
        ? 'claim_event=$5'
        : op === 'progress'
          ? 'progress=progress || jsonb_build_array($5::text)'
          : op === 'close'
            ? 'evidence=$5'
            : 'cancel_reason=$5';
    await tx.query(
      `UPDATE sense.task_card SET ${assignment},status=$6,updated_at=now()
    WHERE org=$1 AND room=$2 AND agent=$3 AND id=$4`,
      [...key, id, value, status],
    );
    if (op === 'cancel') {
      const related = await tx.query<Work>(
        `SELECT * FROM sense.work WHERE org=$1 AND room=$2 AND agent=$3 AND (id=$4 OR task_id=$4) AND state NOT IN ('sent','blocked') FOR UPDATE`,
        [...key, id],
      );
      for (const w of related.rows) await block(scoped(tx), w, 'task_cancelled');
    }
    await tx.query("INSERT INTO sense.operation_log(org,room,kind,ref,outcome) VALUES($1,$2,'task',$3,$4)", [
      org,
      room,
      id,
      status,
    ]);
    return { code: 200, data: { id, status } };
  });
}

export async function overview(db: Database, org: string, room: string) {
  return db.transaction(async (tx) => {
    const key = [org, room];
    const counts = await tx.query(
      `SELECT
     (SELECT count(*) FROM sense.work WHERE org=$1 AND room=$2 AND state='review') AS review,
     (SELECT count(*) FROM sense.work WHERE org=$1 AND room=$2 AND state='blocked') AS blocked,
     (SELECT count(*) FROM sense.work WHERE org=$1 AND room=$2 AND state='sent') AS sent,
     (SELECT count(*) FROM sense.work w JOIN sense.agent_run r USING(request_id) WHERE w.org=$1 AND w.room=$2 AND r.status IN ('unknown','submitting')) AS unresolved,
     (SELECT count(*) FROM sense.room_event WHERE org=$1 AND room=$2 AND NOT decrypted AND NOT removed) AS awaiting_decryption,
     (SELECT count(*) FROM sense.work w JOIN sense.agent_run r USING(request_id) WHERE w.org=$1 AND w.room=$2 AND w.proactive) AS proactive_runs,
     (SELECT count(*) FROM sense.work w JOIN sense.agent_run r USING(request_id) WHERE w.org=$1 AND w.room=$2 AND NOT w.proactive) AS explicit_runs,
     (SELECT count(*) FROM sense.event_outbox WHERE payload->>'org'=$1 AND payload->>'room_key'=$3 AND published_at IS NULL AND NOT dead) AS backlog,
     (SELECT count(*) FROM sense.event_outbox WHERE payload->>'org'=$1 AND payload->>'room_key'=$3 AND dead) AS dead,
     (SELECT max(version) FROM sense.schema_revision) AS revision`,
      [...key, hash(room).slice(0, 16)],
    );
    const files = await tx.query(
      `SELECT left(file_id,12) AS ref,expires_at,
     CASE WHEN withdrawn THEN 'withdrawn' WHEN expires_at<=now() THEN 'expired' WHEN digest IS NOT NULL THEN 'verified' ELSE 'registered' END AS status
     FROM sense.room_attachment WHERE org=$1 AND room=$2 ORDER BY expires_at DESC LIMIT 100`,
      key,
    );
    const audit = await tx.query(
      'SELECT seq,kind,outcome,at FROM sense.operation_log WHERE org=$1 AND room=$2 ORDER BY seq DESC LIMIT 100',
      key,
    );
    const control = await controls(tx, org, room);
    const reviews = await tx.query(
      `SELECT w.id,w.attempts,CASE WHEN w.local_reply IS NOT NULL THEN 'sending' WHEN r.request_id IS NULL THEN 'preparing' WHEN r.status='complete' THEN 'sending' WHEN r.status='running' THEN 'reading' ELSE 'reconciling' END AS stage
       FROM sense.work w LEFT JOIN sense.agent_run r USING(request_id) WHERE w.org=$1 AND w.room=$2 AND w.state='review' ORDER BY w.created_at LIMIT 100`,
      key,
    );
    const pending = await tx.query(
      "SELECT count(*) AS n FROM sense.agent_run r JOIN sense.work w USING(request_id) WHERE w.org=$1 AND w.room=$2 AND r.remote_stop='pending'",
      key,
    );
    const metrics = {
      task_token_limit: Number(
        (await tx.query('SELECT task_token_limit FROM sense.room_control WHERE org=$1 AND room=$2', key))
          .rows[0]?.task_token_limit ?? 0,
      ),
      ...counts.rows[0]!,
      daily_tokens: Number(control.used),
      daily_limit: control.daily_limit,
      paused: Number(control.paused),
      budget_exhausted: Number(Number(control.used) >= control.daily_limit),
      pending_stops: Number(pending.rows[0]!.n),
    };
    const alerts = Object.entries(metrics)
      .filter(
        ([k, n]) =>
          ['review', 'dead', 'budget_exhausted', 'pending_stops', 'unresolved'].includes(k) && Number(n) > 0,
      )
      .map(([k]) => k);
    return { counts: metrics, alerts, reviews: reviews.rows, files: files.rows, audit: audit.rows };
  });
}

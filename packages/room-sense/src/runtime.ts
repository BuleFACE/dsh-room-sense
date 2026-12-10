import type { Database } from './db.js';
import { hash } from './inbox.js';
import type { Cipher } from './secure.js';

// Internal port. Bind to platform fields only after D1/D2 contract verification.
export interface Trigger {
  org: string;
  room: string;
  thread: string | null;
  agent: string;
  sources: [string, number][];
  prompt: string;
  evidenceScope?: string;
}
type Receipt = { kind: 'accepted'; requestId: string; runId: string } | { kind: 'unknown' | 'refused' };
export interface Platform {
  baseline?(sessionId: string): Promise<string>;
  stop?(requestId: string, runId: string): Promise<{ runId: string; confirmed: boolean }>;
  submit(requestId: string, sessionId: string, prompt: string): Promise<Receipt>;
  lookup(requestId: string): Promise<Receipt>;
}
export interface Page {
  // Trusted scheduling metadata only. Never extract this from generated text.
  followupMs?: number;
  // Cumulative counters for this Run. Never infer turns from C7 page boundaries.
  usage?: { turns: number; tools: number; tokens?: number };
  segmentDelayMs?: number;
  runId: string;
  after: string | null;
  cursor: string;
  text: string;
  state: 'partial' | 'complete' | 'error' | 'truncated' | 'trimmed' | 'resync';
}
const digest = (value: unknown) => hash(JSON.stringify(value));
const sid = (key: string) => 'rs-' + hash(key).slice(0, 16);
export const sessionScope = (t: Pick<Trigger, 'org' | 'room' | 'agent' | 'thread'>, evidence?: string) =>
  digest([t.org, t.room, t.agent, t.thread, ...(evidence ? [evidence] : [])]);

export function triggerKey(t: Omit<Trigger, 'prompt'>) {
  const scope = digest([t.org, t.room, t.agent, t.thread]);
  return digest([scope, [...t.sources].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
}

export class Runtime {
  constructor(
    private db: Database,
    private platform: Platform,
    private limits = { turns: 40, seconds: 7200, tools: 0 },
    private cipher?: Cipher,
  ) {
    if (![limits.turns, limits.seconds, limits.tools].every((x) => Number.isSafeInteger(x) && x >= 0))
      throw Error('invalid watchdog limits');
  }

  async submit(t: Trigger, beforeSubmit?: () => Promise<boolean>) {
    if (!t.sources.length || !t.prompt.trim()) throw Error('missing source or question');
    const scope = sessionScope(t, t.evidenceScope);
    const initial = sid(
      t.evidenceScope
        ? JSON.stringify([scope, 0])
        : t.thread
          ? JSON.stringify([t.org, t.room, t.agent, t.thread, 0])
          : JSON.stringify([t.org, t.room, t.agent, 0]),
    );
    const trigger = triggerKey(t);
    const requestId = digest([t.org, trigger, t.agent]);
    const session = await this.db.transaction(async (tx) => {
      await tx.query(
        'INSERT INTO sense.session_map(scope,session_id) VALUES ($1,$2) ON CONFLICT(scope) DO NOTHING',
        [scope, initial],
      );
      const {
        rows: [mapping],
      } = await tx.query<{ session_id: string; generation: number; cursor: string | null }>(
        'SELECT * FROM sense.session_map WHERE scope=$1 FOR UPDATE',
        [scope],
      );
      const {
        rows: [old],
      } = await tx.query('SELECT * FROM sense.agent_run WHERE request_id=$1', [requestId]);
      if (old && old.request_hash !== hash(t.prompt)) throw Error('request conflict');
      if (old && (old.status !== 'refused' || old.cancelled)) return null;
      const busy = await tx.query(
        `SELECT 1 FROM sense.agent_run WHERE scope=$1
        AND status IN ('submitting','unknown','running','frozen')`,
        [scope],
      );
      if (busy.rows.length) throw Error('session busy');
      await tx.query(
        `INSERT INTO sense.task_meter(org,room,agent,task_id)
        SELECT org,room,agent,task_id FROM sense.work WHERE request_id=$1 AND task_id IS NOT NULL ON CONFLICT DO NOTHING`,
        [requestId],
      );
      await tx.query(
        `INSERT INTO sense.agent_run(org,trigger_key,agent,request_hash,request_id,scope,session_id,generation,status)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'submitting')
        ON CONFLICT(request_id) DO UPDATE SET status='submitting',session_id=excluded.session_id,generation=excluded.generation`,
        [t.org, trigger, t.agent, hash(t.prompt), requestId, scope, mapping!.session_id, mapping!.generation],
      );
      return mapping!;
    });
    if (session) {
      if (this.platform.baseline && session.cursor === null) {
        try {
          const cursor = await this.platform.baseline(session.session_id);
          if (!cursor) throw Error('missing baseline');
          const updated = await this.db.transaction((tx) =>
            tx.query(
              `UPDATE sense.session_map s SET cursor=$2 WHERE s.scope=$1 AND s.generation=$3 AND s.cursor IS NULL
            AND EXISTS(SELECT FROM sense.agent_run r WHERE r.request_id=$4 AND r.status='submitting' AND NOT r.cancelled) RETURNING scope`,
              [scope, cursor, session.generation, requestId],
            ),
          );
          if (!updated.rows.length) throw Error('stale snapshot');
        } catch {
          await this.bind(requestId, { kind: 'refused' });
          throw Error('snapshot unavailable');
        }
      }
      if (beforeSubmit && !(await beforeSubmit().catch(() => false))) {
        await this.bind(requestId, { kind: 'refused' });
        throw Error('authorization revoked');
      }
      const receipt = await this.platform
        .submit(requestId, session.session_id, t.prompt)
        .catch(() => ({ kind: 'unknown' }) as const);
      await this.bind(requestId, receipt);
      await this.confirmStop(requestId);
    }
    return requestId;
  }

  async reconcile(requestId: string) {
    const receipt = await this.platform.lookup(requestId).catch(() => ({ kind: 'unknown' }) as const);
    await this.bind(requestId, receipt);
    await this.confirmStop(requestId);
  }

  private async bind(id: string, receipt: Receipt) {
    const run =
      receipt.kind === 'accepted' && receipt.requestId === id && receipt.runId.trim() ? receipt.runId : null;
    const status = run ? 'running' : receipt.kind === 'refused' ? 'refused' : 'unknown';
    await this.db.transaction((tx) =>
      tx.query(
        `UPDATE sense.agent_run SET status=$2,run_id=$3
      WHERE request_id=$1 AND status IN ('submitting','unknown')`,
        [id, status, run],
      ),
    );
  }

  async cancel(id: string) {
    await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE sense.agent_run SET cancelled=true,partial='',stop_reason=coalesce(stop_reason,'user'),
        stopped_at=coalesce(stopped_at,now()),remote_stop=coalesce(remote_stop,'pending') WHERE request_id=$1`,
        [id],
      );
      await tx.query(
        "UPDATE sense.outbound_delivery SET status='cancelled',body='' WHERE request_id=$1 AND status='held'",
        [id],
      );
    });
    await this.confirmStop(id);
  }

  async confirmStop(id: string) {
    const stop = this.platform.stop;
    if (!stop) return;
    const {
      rows: [run],
    } = await this.db.transaction((tx) =>
      tx.query<{ run_id: string }>(
        "SELECT run_id FROM sense.agent_run WHERE request_id=$1 AND remote_stop='pending' AND run_id IS NOT NULL",
        [id],
      ),
    );
    if (!run) return;
    const receipt = await stop.call(this.platform, id, run.run_id).catch(() => null);
    if (receipt?.confirmed === true && receipt.runId === run.run_id)
      await this.db.transaction((tx) =>
        tx.query(
          `UPDATE sense.agent_run SET remote_stop='confirmed',status='cancelled'
        WHERE request_id=$1 AND run_id=$2 AND cancelled AND remote_stop='pending'`,
          [id, run.run_id],
        ),
      );
  }

  async retryStops(org: string, rooms?: string[]) {
    if (!this.platform.stop) return 0;
    const pending = await this.db.transaction((tx) =>
      tx.query<{ request_id: string; run_id: string | null }>(
        "SELECT request_id,run_id FROM sense.agent_run r WHERE org=$1 AND cancelled AND remote_stop='pending' AND ($2::text[] IS NULL OR EXISTS(SELECT FROM sense.work w WHERE w.request_id=r.request_id AND w.room=ANY($2::text[]))) ORDER BY stopped_at LIMIT 50",
        [org, rooms ?? null],
      ),
    );
    for (const r of pending.rows) {
      if (r.run_id) await this.confirmStop(r.request_id);
      else await this.reconcile(r.request_id);
    }
    return pending.rows.length;
  }

  // Covers stalled Runs with no new pages. Local blocking commits before the remote request.
  async sweep(org: string, rooms?: string[]) {
    const { rows } = await this.db.transaction((tx) =>
      tx.query<{ request_id: string }>(
        `
      UPDATE sense.agent_run SET cancelled=true,partial='',stop_reason='duration',stopped_at=now(),remote_stop='pending'
      WHERE org=$2 AND NOT cancelled AND status IN ('submitting','unknown','running','frozen')
      AND ($3::text[] IS NULL OR EXISTS(SELECT FROM sense.work w WHERE w.request_id=agent_run.request_id AND w.room=ANY($3::text[])))
      AND started_at + interval '1 second' * $1 <= clock_timestamp() RETURNING request_id`,
        [this.limits.seconds, org, rooms ?? null],
      ),
    );
    for (const row of rows) await this.confirmStop(row.request_id);
    return rows.length;
  }

  async append(id: string, page: Page) {
    const result = await this.db.transaction(async (tx) => {
      const {
        rows: [r],
      } = await tx.query<{
        scope: string;
        partial: string;
        pending_high: number | null;
        tokens: string;
        cancelled: boolean;
        cursor: string | null;
        org: string;
        session_id: string;
        generation: number;
        turns: number;
        tools: number;
        expired: boolean;
      }>(
        `SELECT r.*,s.cursor,(r.expires_at<=clock_timestamp() OR r.started_at + interval '1 second' * $3 <= clock_timestamp()) AS expired
        FROM sense.agent_run r JOIN sense.session_map s
        ON r.scope=s.scope AND r.generation=s.generation AND r.session_id=s.session_id
        WHERE r.request_id=$1 AND r.run_id=$2 AND r.status='running' FOR UPDATE OF s,r`,
        [id, page.runId, this.limits.seconds],
      );
      if (!r || page.after !== r.cursor) return 'ignored';
      if (r.cancelled) return 'cancelled';
      const { turns, tools } = page.usage ?? r;
      const tokens = page.usage?.tokens ?? Number(r.tokens);
      if (!Number.isSafeInteger(tokens) || tokens < Number(r.tokens)) throw Error('invalid token counter');
      if (tokens > Number(r.tokens)) {
        await tx.query(
          `INSERT INTO sense.room_usage AS u(org,room,day,tokens)
          SELECT org,room,(now() AT TIME ZONE 'UTC')::date,$2 FROM sense.work WHERE request_id=$1
          ON CONFLICT(org,room,day) DO UPDATE SET tokens=u.tokens+excluded.tokens`,
          [id, tokens - Number(r.tokens)],
        );
        await tx.query('UPDATE sense.agent_run SET tokens=$2 WHERE request_id=$1', [id, tokens]);
      }
      if (!Number.isSafeInteger(turns) || !Number.isSafeInteger(tools) || turns < r.turns || tools < r.tools)
        throw Error('invalid usage');
      const meter = await tx.query<{ reason: string | null }>(
        `UPDATE sense.task_meter m SET turns=m.turns+$2,tools=m.tools+$3,tokens=m.tokens+$4,
        blocked=coalesce(m.blocked,CASE WHEN m.started_at+interval '1 second' * $5<=clock_timestamp() THEN 'task_duration'
          WHEN m.turns+$2>$6 THEN 'task_turns' WHEN m.tools+$3>$7 THEN 'task_tools'
          WHEN m.tokens+$4>c.task_token_limit THEN 'task_tokens' END)
        FROM sense.work w LEFT JOIN sense.room_control c USING(org,room)
        WHERE w.request_id=$1 AND (m.org,m.room,m.agent,m.task_id)=(w.org,w.room,w.agent,w.task_id)
        RETURNING m.blocked AS reason`,
        [
          id,
          turns - r.turns,
          tools - r.tools,
          tokens - Number(r.tokens),
          this.limits.seconds,
          this.limits.turns,
          this.limits.tools,
        ],
      );
      const reason =
        meter.rows[0]?.reason ??
        (r.expired
          ? 'duration'
          : turns > this.limits.turns
            ? 'turns'
            : tools > this.limits.tools
              ? 'tools'
              : null);
      if (reason) {
        await tx.query(
          `UPDATE sense.agent_run SET cancelled=true,partial='',stop_reason=$2,
          stopped_at=now(),remote_stop='pending',turns=$3,tools=$4 WHERE request_id=$1`,
          [id, reason, Math.min(turns, 2147483647), Math.min(tools, 2147483647)],
        );
        return 'blocked';
      }
      await tx.query('UPDATE sense.agent_run SET turns=$2,tools=$3 WHERE request_id=$1', [id, turns, tools]);
      if (page.state === 'trimmed') {
        await tx.query(
          "INSERT INTO sense.operation_log(org,room,kind,ref,outcome) SELECT org,room,'session',id,'trimmed' FROM sense.work WHERE request_id=$1",
          [id],
        );
        await tx.query(
          `UPDATE sense.session_map SET generation=generation+1,session_id=$2,degraded=true,cursor=NULL
          WHERE scope=$1 AND generation=$3`,
          [r.scope, sid(JSON.stringify([r.scope, r.generation + 1])), r.generation],
        );
        await tx.query("UPDATE sense.agent_run SET status='lost',partial='' WHERE request_id=$1", [id]);
        return 'lost';
      }
      if (page.state === 'resync' || !page.cursor || page.cursor === page.after) {
        await tx.query("UPDATE sense.agent_run SET status='frozen' WHERE request_id=$1", [id]);
        return 'frozen';
      }
      let chunk = (r.pending_high === null ? '' : String.fromCharCode(r.pending_high)) + page.text;
      const last = chunk.charCodeAt(chunk.length - 1);
      const pending = page.state === 'partial' && last >= 0xd800 && last <= 0xdbff ? last : null;
      if (pending !== null) chunk = chunk.slice(0, -1);
      const malformed = /[\u0000\uD800-\uDFFF]/u.test(chunk);
      const previous = this.cipher && r.partial ? this.cipher.open(id + '/partial', r.partial) : r.partial;
      const body = malformed ? '' : previous + chunk;
      const segmentDelay = page.segmentDelayMs ?? 0;
      const delay = page.followupMs ?? 0;
      const status =
        malformed ||
        !Number.isSafeInteger(segmentDelay) ||
        segmentDelay < 0 ||
        segmentDelay > 30000 ||
        (segmentDelay > 0 && page.state !== 'complete') ||
        !Number.isSafeInteger(delay) ||
        delay < 0 ||
        delay > 86400000 ||
        (delay > 0 && page.state !== 'complete')
          ? 'failed'
          : page.state === 'partial'
            ? 'running'
            : page.state === 'complete' && body.trim()
              ? 'complete'
              : 'failed';
      await tx.query('UPDATE sense.session_map SET cursor=$2 WHERE scope=$1', [r.scope, page.cursor]);
      await tx.query('UPDATE sense.agent_run SET partial=$2,status=$3,pending_high=$4 WHERE request_id=$1', [
        id,
        status === 'running' ? (this.cipher?.seal(id + '/partial', body) ?? body) : '',
        status,
        status === 'running' ? pending : null,
      ]);
      if (status === 'complete') {
        if (segmentDelay)
          await tx.query('UPDATE sense.work SET segment_delay=$2 WHERE request_id=$1', [id, segmentDelay]);
        if (delay) {
          await tx.query(
            "UPDATE sense.work SET followup=true,due=clock_timestamp()+interval '1 millisecond' * $2 WHERE request_id=$1",
            [id, delay],
          );
          await tx.query(
            "UPDATE sense.agent_run r SET expires_at=greatest(r.expires_at,w.due+interval '10 minutes') FROM sense.work w WHERE r.request_id=$1 AND w.request_id=r.request_id",
            [id],
          );
        }
        await tx.query('INSERT INTO sense.outbound_delivery(request_id,txn_id,body) VALUES ($1,$2,$3)', [
          id,
          digest([r.org, r.session_id, r.generation, page.runId, 0, 0]),
          this.cipher?.seal(id + '/held', body) ?? body,
        ]);
      }
      return status;
    });
    if (result === 'blocked') await this.confirmStop(id);
    return result;
  }
}

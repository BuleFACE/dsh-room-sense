import { randomUUID, randomInt } from 'node:crypto';
import type { Cipher } from './secure.js';
import { permissionGate } from './controls.js';
import type { Database } from './db.js';
import { Runtime, type Page, type Platform } from './runtime.js';
import { block, scoped, validSources, plan, type Work } from './planner.js';
import { expire } from './secure.js';
import {
  attachments,
  material,
  permits,
  Clarification,
  permittedQuote,
  type HistoryPort,
  type Grant,
  type MediaPort,
} from './material.js';
import { hash } from './inbox.js';
import { reserve, maySend, acknowledge, type Intent } from './governor.js';
import { evidenceScope, generateFile } from './evidence.js';
import { deliverFile } from './media.js';

export interface Ports {
  client?: boolean;
  signalWork?: (w: Work, phase: 'begin' | 'end') => Promise<void>;
  explicitOnly?: boolean;
  proactiveAllowed?: (w: Work) => boolean;
  rooms?: string[];
  cipher: Cipher;
  history?: HistoryPort;
  platform: Platform & { read(run: string, cursor: string | null, session?: string): Promise<Page> };
  authorize(w: Work): Promise<Grant>;
  send(w: Work, body: string, txn: string): Promise<string>;
  media?: MediaPort;
  mediaFor?: (w: Work) => MediaPort | undefined;
  files?: (w: Work) => Parameters<typeof deliverFile>[3];
}
function intent(w: Work, g: Grant): Intent {
  return {
    org: w.org,
    room: w.room,
    agent: w.agent,
    authorized: permits(w, g),
    observing: g.observing,
    cancelled: false,
    typing: g.typing,
    quiet: g.quiet ?? false,
    budgetAvailable: g.budgetAvailable,
    score: w.score,
    proactive: w.proactive,
    ...(w.claim ? { claim: { id: w.id, title: '群聊任务', refs: w.sources.map((x) => x[0]) } } : {}),
  };
}
export function segments(text: string, max = 4000) {
  if (!Number.isSafeInteger(max) || max < 4) throw Error('invalid segment size');
  const result: string[] = [];
  let part = '',
    size = 0;
  const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });
  // Keep a complete fenced example together when it fits into one Matrix message.
  function* units() {
    let start = 0;
    for (const match of text.matchAll(/^```[^\n]*\n[\s\S]*?^```[ \t]*(?=\r?$)/gm)) {
      for (const x of segmenter.segment(text.slice(start, match.index))) yield x.segment;
      if (Buffer.byteLength(match[0]) <= max) yield match[0];
      else for (const x of segmenter.segment(match[0])) yield x.segment;
      start = match.index! + match[0].length;
    }
    for (const x of segmenter.segment(text.slice(start))) yield x.segment;
  }
  for (const char of units()) {
    const bytes = Buffer.byteLength(char);
    if (bytes > max) throw Error('oversized grapheme');
    if (size + bytes > max) {
      result.push(part);
      part = '';
      size = 0;
    }
    part += char;
    size += bytes;
  }
  if (part) result.push(part);
  return result;
}
async function current(db: Database, w: Work, p: Ports) {
  if (await permissionGate(db, w)) return null;
  const g = await p.authorize(w);
  if (!permits(w, g) || (w.action !== 'text' && !g.allowedActions.includes('file'))) return null;
  for (const [id, digest] of w.remote_quotes) {
    const text = await permittedQuote(db, w, g, id, p.history);
    if (!text || hash(text) !== digest) return null;
  }
  let scope: string | null = null;
  if (w.file_ids.length) {
    const all = await attachments(db, g);
    const selected = all.filter((f) => w.file_ids.includes(f.id));
    if (!g.allowedActions.includes('analyze') || selected.length !== w.file_ids.length) return null;
    scope = evidenceScope(selected, g, 'send');
  }
  if (
    w.auth_version &&
    w.auth_version !== hash(JSON.stringify([g.version, g.clientScope ? [g.clientScope, scope] : scope]))
  )
    return null;
  const valid = await db.transaction(async (tx) => {
    if (!(await validSources(tx, w, g.levels))) return false;
    if (w.context_ids.length) {
      if (!w.context_ids.every((id) => g.visible.has(id) && g.agentVisible.has(id))) return false;
      const history = await tx.query(
        `SELECT id,revision FROM sense.room_event e WHERE org=$1 AND room=$2 AND (thread_root IS NOT DISTINCT FROM $3 OR ($6 AND id=$3 AND thread_root IS NULL))
        AND id=ANY($4::text[]) AND level=ANY($5::text[]) AND decrypted AND NOT removed
        AND NOT EXISTS (SELECT FROM sense.room_event x WHERE x.org=e.org AND x.room=e.room AND x.sender=e.sender AND x.replaces=e.id AND NOT x.removed)`,
        [w.org, w.room, w.thread, w.context_ids, g.levels, !!g.clientScope],
      );
      if (history.rows.length !== w.context_ids.length) return false;
      if (
        w.context_versions.length !== w.context_ids.length ||
        !w.context_versions.every(([id, rev]) =>
          history.rows.some((row) => row.id === id && row.revision === rev),
        )
      )
        return false;
    }
    if (w.followup) {
      const newer = await tx.query(
        "SELECT 1 FROM sense.room_event WHERE org=$1 AND room=$2 AND thread_root IS NOT DISTINCT FROM $3 AND sender=$4 AND kind='m.room.message' AND NOT removed AND stream_order>(SELECT max(stream_order) FROM sense.room_event WHERE org=$1 AND room=$2 AND id=ANY($5::text[])) LIMIT 1",
        [w.org, w.room, w.thread, w.sender, w.sources.map((x) => x[0])],
      );
      if (newer.rows.length) return false;
    }
    const { rows } = await tx.query(
      `SELECT 1 FROM sense.work b LEFT JOIN sense.agent_run r ON r.request_id=b.request_id
      WHERE b.id=$1 AND b.owner=$2 AND b.locked_until>clock_timestamp() AND b.state NOT IN ('sent','blocked')
      AND (r.expires_at IS NULL OR r.expires_at>clock_timestamp()) AND NOT coalesce(r.cancelled,false) AND NOT EXISTS(SELECT FROM sense.task_card c WHERE c.id=b.id AND c.org=b.org AND c.room=b.room AND c.status='cancelled')`,
      [w.id, w.owner],
    );
    return !!rows.length;
  });
  return valid ? g : null;
}

async function dispatch(db: Database, w: Work, p: Ports, body: string, runId: string) {
  const grant = await current(db, w, p);
  if (!grant) return block(db, w, 'revoked');
  const i = intent(w, grant);
  if (!w.lease) {
    const result = await db.transaction(async (tx) => {
      const locked = await tx.query(
        "SELECT id FROM sense.work WHERE id=$1 AND owner=$2 AND state='sending' FOR UPDATE",
        [w.id, w.owner],
      );
      if (!locked.rows.length) return { reason: 'stale' };
      const lease = await reserve(scoped(tx), i);
      if ('version' in lease)
        await tx.query('UPDATE sense.work SET lease=$2 WHERE id=$1', [w.id, lease.version]);
      return lease;
    });
    if (!('version' in result)) return block(db, w, result.reason);
    w.lease = result.version;
  }
  const allowed = async () => {
    const g = await current(db, w, p);
    return !!g && (await maySend(db, intent(w, g), String(w.lease))) && !(await permissionGate(db, w));
  };
  const parts = w.action === 'text' ? segments(body) : [body];
  let event = '';
  for (const [part, text] of parts.entries()) {
    const txn = hash(JSON.stringify([w.org, w.id, part]));
    const sent = await db.transaction((tx) =>
      tx.query<{ event_id: string }>('SELECT event_id FROM sense.sent_part WHERE work_id=$1 AND part=$2', [
        w.id,
        part,
      ]),
    );
    if (sent.rows[0]) {
      event = sent.rows[0].event_id;
      continue;
    }
    if (!(await allowed())) return block(db, w, 'send_guard');
    if (w.action === 'text') {
      // Model text is always literal; only a trusted local intent can create an attachment.
      event = await p.send(w, text, txn);
    } else {
      if (!p.files || !['md', 'txt', 'py'].includes(w.action)) return block(db, w, 'file_disabled');
      let file;
      try {
        file = generateFile(
          { runId, complete: true, action: JSON.parse(body) },
          { runId, extension: w.action as 'md' | 'txt' | 'py' },
        );
      } catch {
        return block(db, w, 'invalid_file_action');
      }
      const port = p.files(w);
      event = await deliverFile(
        db,
        { ...w, requestId: w.request_id, part, encrypted: grant.encrypted },
        file,
        {
          ...port,
          allowed: async () => (await allowed()) && (await port.allowed()),
        },
      );
    }
    if (!/^\$\S+$/.test(event)) throw Error('ambiguous receipt');
    const pause = part + 1 < parts.length && w.segment_delay > 0 ? randomInt(1, w.segment_delay + 1) : 0;
    await db.transaction(async (tx) => {
      await tx.query('INSERT INTO sense.sent_part VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [
        w.id,
        part,
        txn,
        event,
      ]);
      if (pause)
        await tx.query(
          "UPDATE sense.work SET due=clock_timestamp()+interval '1 millisecond' * $3 WHERE id=$1 AND owner=$2",
          [w.id, w.owner, pause],
        );
    });
    if (pause) return;
  }
  const finalized = await db.transaction(async (tx) => {
    const locked = await tx.query(
      "SELECT 1 FROM sense.work WHERE id=$1 AND owner=$2 AND state='sending' FOR UPDATE",
      [w.id, w.owner],
    );
    if (!locked.rows.length) return;
    // A receipt may arrive after a lease expired. Preserve the receipt, fence the stale
    // claimant and never retry an already delivered segment under a new lease.
    const lease = await tx.query(
      'SELECT 1 FROM sense.speak_lease WHERE org=$1 AND room=$2 AND agent=$3 AND version=$4 AND expires_at>clock_timestamp() FOR UPDATE',
      [w.org, w.room, w.agent, w.lease],
    );
    if (!lease.rows.length) return false;
    await acknowledge(scoped(tx), i, String(w.lease), event);
    await tx.query("UPDATE sense.work SET state='sent',last_event=$2,reason=NULL WHERE id=$1", [w.id, event]);
    await tx.query("UPDATE sense.outbound_delivery SET status='sent',body='' WHERE request_id=$1", [
      w.request_id,
    ]);
    await tx.query(
      "INSERT INTO sense.operation_log(org,room,kind,ref,outcome) VALUES($1,$2,'work',$3,'sent')",
      [w.org, w.room, w.id],
    );
    return true;
  });
  if (finalized === false) await block(db, w, 'lease_expired_after_receipt');
  if (finalized) await p.signalWork?.(w, 'end');
}

async function step(db: Database, w: Work, p: Ports) {
  if (w.proactive && (p.explicitOnly || p.proactiveAllowed?.(w) === false))
    return block(db, w, 'explicit_only');
  const denied = await permissionGate(db, w);
  if (denied) return block(db, w, denied);
  const rt = new Runtime(db, p.platform, undefined, p.cipher);
  const getRun = async () =>
    (
      await db.transaction((tx) =>
        tx.query<{
          status: string;
          run_id: string;
          session_id: string;
          cursor: string | null;
          body: string | null;
        }>(
          `
   SELECT r.status,r.run_id,r.session_id,s.cursor,d.body FROM sense.agent_run r JOIN sense.session_map s ON r.scope=s.scope AND r.generation=s.generation AND r.session_id=s.session_id
   LEFT JOIN sense.outbound_delivery d ON d.request_id=r.request_id AND d.status='held' WHERE r.request_id=$1 AND r.org=$2`,
          [w.request_id, w.org],
        ),
      )
    ).rows[0];
  if (!(await current(db, w, p))) return block(db, w, 'revoked');
  const clarify = () =>
    dispatch(
      db,
      w,
      p,
      '请直接回复要分析的文件消息，或提供唯一文件名或 file_id，每次最多选择三个文件。',
      'local',
    );
  if (w.local_reply === 'clarify') return clarify();
  let run = await getRun();
  if (!run || run.status === 'refused') {
    if (new Date(w.deadline).getTime() <= Date.now()) return block(db, w, 'expired');
    let packet;
    try {
      packet = await material(db, w, () => p.authorize(w), p.mediaFor?.(w) ?? p.media, 8000, p.history);
    } catch (e) {
      if (!(e instanceof Clarification)) throw e;
      if (w.proactive) return block(db, w, 'ambiguous_file');
      await db.transaction((tx) =>
        tx.query(
          "UPDATE sense.work SET state='sending',local_reply='clarify',claim=false WHERE id=$1 AND owner=$2",
          [w.id, w.owner],
        ),
      );
      w.claim = false;
      return clarify();
    }
    w.degraded = packet.degraded;
    w.remote_quotes = packet.remoteQuotes;
    w.context_versions = packet.contextVersions;
    w.auth_version = packet.version;
    w.file_ids = packet.files;
    w.context_ids = packet.contextIds;
    w.action = packet.action;
    const saved = await db.transaction((tx) =>
      tx.query(
        `UPDATE sense.work SET auth_version=$3,file_ids=$4,action=$5,context_ids=$6,degraded=$7,remote_quotes=$8,context_versions=$9,state='reading'
    WHERE id=$1 AND owner=$2 AND state IN ('queued','reading') RETURNING id`,
        [
          w.id,
          w.owner,
          w.auth_version,
          JSON.stringify(w.file_ids),
          w.action,
          JSON.stringify(w.context_ids),
          w.degraded,
          JSON.stringify(w.remote_quotes),
          JSON.stringify(w.context_versions),
        ],
      ),
    );
    if (!saved.rows.length || !(await current(db, w, p))) return block(db, w, 'revoked');
    await p.signalWork?.(w, 'begin');
    const id = await rt.submit(
      {
        ...w,
        prompt: packet.prompt,
        ...(p.client
          ? { evidenceScope: hash(JSON.stringify([w.request_id, w.sender, packet.version])) }
          : packet.isolated
            ? { evidenceScope: packet.isolated }
            : {}),
      },
      p.client ? async () => !!(await current(db, w, p)) : undefined,
    );
    if (id !== w.request_id) throw Error('trigger mismatch');
    run = await getRun();
  }
  if (run?.status === 'submitting' || run?.status === 'unknown') {
    await rt.reconcile(w.request_id);
    run = await getRun();
  }
  if (!run || run.status === 'refused' || run.status === 'unknown' || run.status === 'submitting')
    throw Error('unresolved request');
  if (run.status === 'running') {
    const page = await p.platform.read(run.run_id, run.cursor, run.session_id);
    const late = await permissionGate(db, w);
    if (late) return block(db, w, late);
    if (
      page.state === 'partial' &&
      page.runId === run.run_id &&
      page.after === run.cursor &&
      page.cursor === run.cursor &&
      page.text === ''
    ) {
      await db.transaction((tx) =>
        tx.query(
          "UPDATE sense.work SET due=clock_timestamp()+interval '2 seconds' WHERE id=$1 AND owner=$2",
          [w.id, w.owner],
        ),
      );
      return;
    }
    const state = await rt.append(w.request_id, page);
    if (state === 'blocked') return block(db, w, (await permissionGate(db, w)) ?? 'watchdog');
    if (state === 'ignored') throw Error('unrelated page');
    if (state === 'running' || (state === 'complete' && page.followupMs)) return;
    if (state === 'complete') w.segment_delay = page.segmentDelayMs ?? 0;
    run = await getRun();
  }
  if (!run || run.status !== 'complete' || !run.body) return block(db, w, 'incomplete_result');
  await db.transaction((tx) =>
    tx.query("UPDATE sense.work SET state='sending' WHERE id=$1 AND owner=$2 AND state='reading'", [
      w.id,
      w.owner,
    ]),
  );
  const content = p.cipher.open(w.request_id + '/held', run.body);
  if (!w.claim && w.action === 'text' && /^(?:我来|我负责|我认领|我接手)/u.test(content.trim()))
    return block(db, w, 'missing_task');
  return dispatch(
    db,
    w,
    p,
    w.degraded && w.action === 'text' ? '部分历史不可读，以下仅依据可见消息。\n' + content : content,
    run.run_id,
  );
}

// One bounded page or delivery attempt per call. A crashed worker loses ownership after 60 seconds.
export async function workerCycle(db: Database, org: string, p: Ports, limit = 20, signal?: AbortSignal) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error('invalid cycle limit');
  const rt = new Runtime(db, p.platform, undefined, p.cipher);
  await expire(db, org);
  await rt.retryStops(org, p.rooms);
  await rt.sweep(org, p.rooms);
  const planned = await plan(db, org, new Date(), p.rooms);
  let processed = 0;
  while (!signal?.aborted && processed < limit && (await workNext(db, org, p))) processed++;
  return { planned: planned.length, processed };
}

export async function workNext(db: Database, org: string, p: Ports) {
  const {
    rows: [job],
  } = await db.transaction((tx) =>
    tx.query<Work>(
      `UPDATE sense.work SET owner=$2,locked_until=clock_timestamp()+interval '60 seconds'
 WHERE id=(SELECT id FROM sense.work WHERE org=$1 AND ($3::text[] IS NULL OR room=ANY($3::text[])) AND state IN ('queued','reading','sending')
 AND due<=clock_timestamp() AND (locked_until IS NULL OR locked_until<clock_timestamp())
 ORDER BY proactive,due,id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,
      [org, randomUUID(), p.rooms ?? null],
    ),
  );
  if (!job) return false;
  try {
    await step(db, job, p);
    await new Runtime(db, p.platform).confirmStop(job.request_id);
    await db.transaction((tx) =>
      tx.query('UPDATE sense.work SET owner=NULL,locked_until=NULL,attempts=0 WHERE id=$1 AND owner=$2', [
        job.id,
        job.owner,
      ]),
    );
  } catch {
    await db.transaction((tx) =>
      tx.query(
        `UPDATE sense.work SET owner=NULL,locked_until=NULL,attempts=attempts+1,
    state=CASE WHEN attempts>=4 THEN 'review' ELSE state END,reason='retry',
    due=clock_timestamp()+interval '1 second'*power(2,attempts) WHERE id=$1 AND owner=$2 AND state NOT IN ('sent','blocked')`,
        [job.id, job.owner],
      ),
    );
  }
  return true;
}

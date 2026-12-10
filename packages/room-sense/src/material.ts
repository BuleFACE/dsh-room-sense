import type { Database } from './db.js';
import type { Work } from './planner.js';
import { hash } from './inbox.js';
import { context } from './context.js';
import { sessionScope } from './runtime.js';
import { evidenceScope, logEvidence, selectFile, type Permission, type Attachment } from './evidence.js';
import { downloadFiles } from './media.js';
import { inspectConfig } from './inspect.js';
import { createHash } from 'node:crypto';

export interface Grant extends Permission {
  clientScope?: string;
  encrypted: boolean;
  typing: boolean;
  budgetAvailable: boolean;
  observing: boolean;
  quiet?: boolean;
  allowedActions: ('reply' | 'claim' | 'file' | 'analyze')[];
}
export type MediaPort = Parameters<typeof downloadFiles>[2];
export type HistoryPort = (w: Work, event: string) => Promise<string | null>;
export async function permittedQuote(db: Database, w: Work, grant: Grant, id: string, lookup?: HistoryPort) {
  if (
    !lookup ||
    grant.encrypted ||
    !permits(w, grant) ||
    !grant.visible.has(id) ||
    !grant.agentVisible.has(id)
  )
    return null;
  const local = await db.transaction((tx) =>
    tx.query(
      `SELECT FROM sense.tombstone WHERE org=$1 AND room=$2 AND id=$3 UNION ALL
   SELECT FROM sense.room_event WHERE org=$1 AND room=$2 AND (id=$3 OR replaces=$3) LIMIT 1`,
      [w.org, w.room, id],
    ),
  );
  if (local.rows.length) return null;
  const body = await lookup(w, id).catch(() => null);
  return body && Buffer.byteLength(body) <= 2048 ? body : null;
}
type Source = Attachment & { mxc: string; encryption?: { keyRef: string; cipherSha256: string } } & Record<
    string,
    unknown
  >;
export class Clarification extends Error {}
export function permits(w: Work, g: Grant) {
  return (
    g.org === w.org &&
    g.room === w.room &&
    g.thread === w.thread &&
    g.agent === w.agent &&
    g.requester === w.sender &&
    g.modelAllowed &&
    g.audienceAllowed &&
    !g.observing &&
    g.allowedActions.includes('reply') &&
    (!w.claim || g.allowedActions.includes('claim')) &&
    w.sources.every(([id]) => g.visible.has(id) && g.agentVisible.has(id))
  );
}
export async function attachments(db: Database, g: Grant) {
  const result = await db.transaction((tx) =>
    tx.query<Source>(
      `SELECT a.org,a.room,e.thread_root AS thread,a.file_id AS id,
   a.event_id AS event,a.revision,a.name,e.level,a.mxc,a.encryption,a.withdrawn,e.attachments->a.ordinal->'sizeBytes' AS declared,extract(epoch FROM a.expires_at)*1000 AS expires
   FROM sense.room_attachment a JOIN sense.room_event e ON (a.org,a.room,a.event_id,a.revision)=(e.org,e.room,e.id,e.revision)
   WHERE a.org=$1 AND a.room=$2 AND e.thread_root IS NOT DISTINCT FROM $3 AND NOT e.removed AND NOT a.withdrawn
    AND a.expires_at>clock_timestamp() AND a.mxc IS NOT NULL AND NOT EXISTS(
    SELECT FROM sense.room_event x WHERE x.org=e.org AND x.room=e.room AND x.replaces=e.id AND x.sender=e.sender AND NOT x.removed)
   ORDER BY e.stream_order,a.ordinal`,
      [g.org, g.room, g.thread],
    ),
  );
  return result.rows.filter(
    (f) => g.visible.has(f.event) && g.agentVisible.has(f.event) && g.levels.includes(f.level),
  );
}

export function decodeText(bytes: Uint8Array) {
  if (bytes.byteLength > 32 * 1024 * 1024 || bytes.includes(0)) throw Error('binary or oversized input');
  for (const encoding of ['utf-8', 'gbk']) {
    try {
      const decoder = new TextDecoder(encoding, { fatal: true });
      const parts: string[] = [];
      for (let start = 0; start < bytes.length; start += 65536)
        parts.push(decoder.decode(bytes.subarray(start, start + 65536), { stream: true }));
      parts.push(decoder.decode());
      return parts.join('');
    } catch {
      /* try second codec */
    }
  }
  throw Error('invalid encoding');
}
export function extractEvidence(file: Source, bytes: Uint8Array) {
  const text = decodeText(bytes);
  const ext = file.name.split('.').pop()?.toLowerCase();
  const base = { file_id: file.id, event_id: file.event, revision: file.revision };
  if (ext === 'json' || ext === 'xml' || ext === 'ini' || ext === 'yml' || ext === 'yaml')
    return {
      ...base,
      check: inspectConfig(ext === 'yml' ? 'yaml' : ext, Buffer.from(text), 'room-sense/v1.5'),
    };
  if (ext !== 'log' && ext !== 'txt') throw Error('unsupported evidence type');
  return { ...base, ...logEvidence(Buffer.from(text)) };
}

export async function timeline(db: Database, g: Grant, before: string | null = null, limit = 40) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw Error('invalid page size');
  const allowed = [...g.visible].filter((id) => g.agentVisible.has(id));
  return (
    await db.transaction((tx) =>
      tx.query<{ id: string; body: string; revision: number; reply_to: string | null; stream_order: string }>(
        `SELECT id,revision,reply_to,stream_order,content->>'body' AS body FROM sense.room_event e WHERE org=$1 AND room=$2
     AND thread_root IS NOT DISTINCT FROM $3 AND id=ANY($4::text[]) AND level=ANY($5::text[]) AND decrypted AND NOT removed
     AND kind='m.room.message' AND replaces IS NULL AND ($6::bigint IS NULL OR stream_order<$6)
     AND NOT EXISTS(SELECT FROM sense.room_event x WHERE x.org=e.org AND x.room=e.room AND x.replaces=e.id AND x.sender=e.sender AND NOT x.removed)
     ORDER BY stream_order DESC LIMIT $7`,
        [g.org, g.room, g.thread, allowed, g.levels, before, limit],
      ),
    )
  ).rows;
}

export async function material(
  db: Database,
  w: Work,
  authorize: () => Promise<Grant>,
  media?: MediaPort,
  budget = 8000,
  lookup?: HistoryPort,
) {
  const grant = await authorize();
  if (!permits(w, grant)) throw Error('unauthorized');
  const history = await timeline(db, grant, null, 200);
  const recover = async (ids: string[]) => {
    const visible = new Set(ids.filter((id) => grant.visible.has(id) && !history.some((x) => x.id === id)));
    if (visible.size) history.push(...(await timeline(db, { ...grant, visible }, null, 200)));
  };
  await recover(w.sources.map((x) => x[0]));
  const input = w.sources.map(([id, rev]) => {
    const source = history.find((x) => x.id === id && x.revision === rev);
    if (!source) throw Error('missing source');
    return source;
  });
  if (grant.clientScope && w.thread) {
    const root = await timeline(db, { ...grant, thread: null, visible: new Set([w.thread]) });
    if (root.length !== 1) throw Error('missing thread root');
    history.push(root[0]!);
  }
  const files = await attachments(db, grant);
  await recover(input.flatMap((x) => (x.reply_to ? [x.reply_to] : [])));
  const requests = input.filter((x) => !files.some((f) => f.event === x.id && f.name === x.body));
  const question = requests.map((x) => x.body).join('\n');
  if (!question.trim()) throw Error('missing explicit question');
  const extension = /(?:生成|导出|回传|下载)[^\n]{0,48}\.(py|md|txt)\b/i.exec(question)?.[1]?.toLowerCase();
  if (extension && !grant.allowedActions.includes('file')) throw Error('file forbidden');
  const fileIntent = /(分析|排查|检查|定位|解读)/.test(question);
  const references = requests.flatMap((x) => [x.id, ...(x.reply_to ? [x.reply_to] : [])]);
  const selected = files.filter((f) => references.includes(f.event));
  const ids = [...question.matchAll(/(?:file_id|文件ID)\s*[:=：]\s*([^\s，。；、,]*)/giu)].map((m) =>
    m[1]!.toLowerCase(),
  );
  if (fileIntent && ids.length) {
    const byId = new Set<Source>();
    for (const id of ids) {
      if (!/^(?:[a-f0-9]{12}|[a-f0-9]{64})$/.test(id)) throw new Clarification();
      const matches = files.filter((f) => f.id.startsWith(id));
      if (matches.length !== 1) throw new Clarification();
      byId.add(matches[0]!);
    }
    if (selected.some((f) => !byId.has(f))) throw new Clarification();
    selected.splice(0, selected.length, ...byId);
  }
  const named = [
    ...question.matchAll(
      /(?:^|[\s“"‘、，])([\p{L}\p{N}_.-]+\.(?:log|txt|json|xml|ya?ml|ini))(?=$|[\s”"’。，、])/giu,
    ),
  ].map((x) => x[1]!);
  if (fileIntent && named.length) {
    const explicit = selected.length > 0;
    for (const name of new Set(named)) {
      const matches = (explicit ? selected : files).filter((x) => x.name === name);
      if (matches.length !== 1) throw new Clarification();
      if (!explicit) selected.push(selectFile(matches, grant, { name }) as Source);
    }
  }
  // A shared time window does not identify an attachment.
  if (fileIntent && !selected.length && /刚才那个|刚才的文件|这些附件|这些日志/.test(question))
    throw new Clarification();
  if (fileIntent && selected.length > 3) throw new Clarification();
  const evidence = [];
  let isolated: string | undefined;
  if (fileIntent && selected.length) {
    if (!media || !grant.allowedActions.includes('analyze')) throw Error('analysis forbidden');
    isolated = evidenceScope(selected, grant, 'model');
    const bytes = await downloadFiles(
      selected.map((f) => f.id),
      async () => {
        const acl = await authorize();
        if (!permits(w, acl) || !acl.allowedActions.includes('analyze') || acl.version !== grant.version)
          throw Error('permission changed');
        return { acl, files: await attachments(db, acl), encrypted: acl.encrypted };
      },
      media,
    );
    for (const [i, f] of selected.entries()) {
      const data = bytes[i]!;
      const digest = createHash('sha256').update(data).digest('hex');
      const saved = await db.transaction((tx) =>
        tx.query(
          `UPDATE sense.room_attachment SET digest=$2 WHERE file_id=$1
       AND NOT withdrawn AND expires_at>now() AND (digest IS NULL OR digest=$2) RETURNING file_id`,
          [f.id, digest],
        ),
      );
      if (!saved.rows.length) throw Error('evidence changed');
      await db.transaction((tx) =>
        tx.query(
          "INSERT INTO sense.operation_log(org,room,kind,ref,outcome) VALUES($1,$2,'attachment',$3,'verified')",
          [w.org, w.room, f.id],
        ),
      );
      evidence.push(extractEvidence(f, data));
    }
  }
  const sources = new Set(input.map((x) => x.id));
  const visible = history.filter((x) => !sources.has(x.id));
  const anchor = input.find((x) => !files.some((f) => f.event === x.id));
  const remoteQuotes: [string, string][] = [];
  const restored: { event_id: string; text: string }[] = [];
  let missing =
    (
      await db.transaction((tx) =>
        tx.query('SELECT 1 FROM sense.session_map WHERE scope=$1 AND degraded', [sessionScope(w, isolated)]),
      )
    ).rows.length > 0;
  for (const id of new Set(input.flatMap((x) => (x.reply_to ? [x.reply_to] : [])))) {
    if (history.some((h) => h.id === id)) continue;
    const text = await permittedQuote(db, w, grant, id, lookup);
    if (!text) {
      missing = true;
      continue;
    }
    remoteQuotes.push([id, hash(text)]);
    restored.push({ event_id: id, text });
  }
  const packet = anchor
    ? await context(
        db,
        { org: w.org, room: w.room, thread: w.thread, allowed: [...visible.map((x) => x.id), anchor.id] },
        anchor.id,
        w.agent,
        budget,
        missing,
      )
    : { digest: { decisions: [], open: [], degraded: true }, recent: [], truncated: false };
  const quotes = history
    .filter(
      (x) =>
        ((grant.clientScope && x.id === w.thread) || input.some((i) => i.reply_to === x.id)) &&
        !files.some((f) => f.event === x.id),
    )
    .map((x) => ({ event_id: x.id, text: x.body }));
  const payload = {
    ...packet,
    trigger: { sources: w.sources, question },
    evidence,
    quotes: [...quotes, ...restored],
  };
  // UTF-8 bytes are a conservative bound for byte-fallback tokenizers. Never truncate the question.
  const size = () => Buffer.byteLength(JSON.stringify(payload));
  for (const list of [packet.recent, packet.digest.open, packet.digest.decisions]) {
    while (size() > budget && list.length) {
      list.shift();
      packet.truncated = true;
    }
  }
  for (const item of evidence) {
    if ('evidence' in item)
      while (size() > budget && item.evidence.length > 1) {
        item.evidence.pop();
        item.truncated = true;
      }
  }
  if (size() > budget) throw Error('required evidence exceeds budget');
  const contextIds = [
    ...new Set(
      [...quotes, ...packet.recent, ...packet.digest.open, ...packet.digest.decisions].map((x) => x.event_id),
    ),
  ];
  return {
    prompt: JSON.stringify(payload),
    remoteQuotes,
    degraded: packet.digest.degraded,
    contextIds,
    contextVersions: contextIds.map(
      (id) => [id, history.find((x) => x.id === id)!.revision] as [string, number],
    ),
    action: extension ?? 'text',
    isolated,
    files: isolated ? selected.map((x) => x.id) : [],
    version: hash(
      JSON.stringify([
        grant.version,
        grant.clientScope ? [grant.clientScope, isolated ?? null] : (isolated ?? null),
      ]),
    ),
  };
}

import { createHash } from 'node:crypto';
import { FILE_THRESHOLD_BYTES } from '../../gateway/src/files.js';
import { hash } from './inbox.js';

export interface Attachment {
  org: string;
  room: string;
  thread: string | null;
  id: string;
  event: string;
  revision: number;
  name: string;
  level: string;
  expires: number;
  withdrawn: boolean;
}
export interface Permission {
  org: string;
  room: string;
  thread: string | null;
  agent: string;
  requester: string;
  version: number;
  levels: string[];
  visible: Set<string>;
  agentVisible: Set<string>;
  modelAllowed: boolean;
  audienceAllowed: boolean;
}

export function selectFile(
  files: Attachment[],
  p: Permission,
  ref: { event?: string; id?: string; name?: string },
  now = Date.now(),
) {
  if (!ref.event && !ref.id && !ref.name) throw Error('explicit reference required');
  const matches = files.filter(
    (f) =>
      f.org === p.org &&
      f.room === p.room &&
      f.thread === p.thread &&
      !f.withdrawn &&
      f.expires > now &&
      p.levels.includes(f.level) &&
      p.visible.has(f.event) &&
      p.agentVisible.has(f.event) &&
      (ref.event === undefined || ref.event === f.event) &&
      (ref.id === undefined || ref.id === f.id) &&
      (ref.name === undefined || ref.name === f.name),
  );
  if (matches.length !== 1) throw Error('file unavailable or ambiguous');
  return matches[0]!;
}

// Resolve live ACLs at each boundary. Never use a file ID alone as an access grant.
export function evidenceScope(files: Attachment[], p: Permission, phase: 'model' | 'send', now = Date.now()) {
  if (!p.modelAllowed || (phase === 'send' && !p.audienceAllowed) || !files.length || files.length > 3)
    throw Error('not authorized');
  const versions = files
    .map((f) => {
      if (selectFile(files, p, { id: f.id }, now) !== f) throw Error('invalid evidence');
      return [f.id, f.event, f.revision];
    })
    .sort(([a], [b]) => String(a).localeCompare(String(b), 'en'));
  return hash(JSON.stringify([p.org, p.room, p.thread, p.agent, p.requester, versions, p.version]));
}

export function logEvidence(bytes: Uint8Array) {
  if (bytes.byteLength > 32 * 1024 * 1024) throw Error('file too large');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (text.includes('\0') || /-----BEGIN .*PRIVATE KEY-----/i.test(text)) throw Error('unsafe input');
  const lines = text.split(/\r?\n/);
  const chosen = new Set<number>();
  let hits = 0;
  for (const [i, line] of lines.entries()) {
    if (!/\b(?:error|fatal|panic|exception|caused by|traceback)\b|异常|错误/i.test(line)) continue;
    if (++hits > 20) break;
    for (let j = Math.max(0, i - 5); j <= Math.min(lines.length - 1, i + 5); j++) chosen.add(j);
  }
  return {
    scannedLines: lines.length,
    truncated: chosen.size < lines.length,
    evidence: [...chosen].map((i) => {
      const s = lines[i]!;
      const sensitive =
        /password|passwd|secret|authorization|bearer|token|api[_-]?key|credential|cookie|private[_-]?key|access[_-]?key|:\/\/[^/\s]+@|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?86[- ]?)?1[3-9]\d{9}|(?:sk-|AKIA)[\w-]{12,}/i.test(
          s,
        );
      return {
        line: i + 1,
        text: sensitive ? '[REDACTED]' : s.slice(0, 2048),
        redacted: sensitive,
        clipped: s.length > 2048,
      };
    }),
  };
}

// Internal file action, not a platform wire format. No URLs, paths or executable behavior.
export function generateFile(
  result: { complete: boolean; runId: string; action: unknown },
  intent: { runId: string; extension: 'py' | 'md' | 'txt' } | null,
) {
  if (!intent || !intent.runId || result.runId !== intent.runId || !result.complete)
    throw Error('unconfirmed result');
  const action = result.action as Record<string, unknown> | null;
  if (
    !action ||
    Object.keys(action).sort().join(',') !== 'content,filename,type' ||
    action.type !== 'file' ||
    typeof action.content !== 'string' ||
    !action.content.trim() ||
    action.content.includes('\0') ||
    typeof action.filename !== 'string' ||
    !/^[\p{L}\p{N}_-]{1,100}\.(py|md|txt)$/u.test(action.filename) ||
    !action.filename.endsWith('.' + intent.extension) ||
    /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(action.filename)
  )
    throw Error('invalid action');
  const bytes = Buffer.from(action.content, 'utf8');
  if (bytes.length >= FILE_THRESHOLD_BYTES) throw Error('file too large');
  return {
    name: action.filename,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    mime: { py: 'text/x-python', md: 'text/markdown', txt: 'text/plain' }[intent.extension],
  };
}

import { createC7SnapshotClient } from '../../gateway/src/c7-snapshot.js';
import { createC7DeltaSource, type C7DeltaPage } from '../../gateway/src/reconcile.js';
import type { Page, Platform } from './runtime.js';
import type { Ports } from './worker.js';
import { matrixOrigin, interact } from './device.js';
import type { Config } from './config.js';
import type { Work } from './planner.js';

// Bind only events carrying verifiable Run identity. Never infer ownership from adjacency.
export function projectPage(runId: string, after: string, delta: C7DeltaPage): Page {
  const base = { runId, after, cursor: String(delta.cursor) };
  if (delta.resyncRequired) return { ...base, text: '', state: 'resync' };
  if (delta.cursor === Number(after) && !delta.events.length && !delta.hasMore)
    return { ...base, text: '', state: 'partial' };
  if (delta.cursor <= Number(after)) throw Error('no progress');
  let text = '',
    state: Page['state'] = 'partial',
    usage: Page['usage'];
  let timing: Pick<Page, 'followupMs' | 'segmentDelayMs'> = {};
  for (const e of delta.events) {
    if (!['TEXT_MESSAGE_CONTENT', 'RUN_FINISHED', 'RUN_ERROR', 'TOOL_CALL_START'].includes(e.type)) continue;
    if (!e.runId) throw Error('unbound projection');
    if (e.runId !== runId) continue;
    if (e.usage !== undefined) {
      const counters = e.usage as { turns: number; tools: number; tokens: number };
      if (
        !counters ||
        ![counters.turns, counters.tools, counters.tokens].every((x) => Number.isSafeInteger(x) && x >= 0)
      )
        throw Error('invalid usage');
      usage = { turns: counters.turns, tools: counters.tools, tokens: counters.tokens };
    }
    if (state !== 'partial') throw Error('event after completion');
    if (e.type === 'TEXT_MESSAGE_CONTENT') {
      if (typeof e.delta !== 'string') throw Error('invalid text');
      text += e.delta;
    } else if (e.type === 'RUN_FINISHED') {
      state = e.finishReason === 'stop' ? 'complete' : e.finishReason === 'length' ? 'truncated' : 'error';
      if (state === 'complete' && e.deliveryControl !== undefined) {
        const c = e.deliveryControl as Record<string, unknown>;
        if (
          !c ||
          typeof c !== 'object' ||
          Array.isArray(c) ||
          Object.keys(c).some((k) => !['followupMs', 'segmentDelayMs'].includes(k))
        )
          throw Error('invalid delivery control');
        for (const key of ['followupMs', 'segmentDelayMs'] as const) {
          const ms = c[key];
          if (ms === undefined) continue;
          if (
            typeof ms !== 'number' ||
            !Number.isSafeInteger(ms) ||
            ms < 0 ||
            ms > (key === 'followupMs' ? 86400000 : 30000)
          )
            throw Error('invalid timing');
          timing[key] = ms;
        }
      }
    } else if (e.type === 'RUN_ERROR' && e.code === 'SESSION_EVENTS_TRIMMED')
      return { ...base, state: 'trimmed', text: '' };
    else state = 'error';
  }
  return { ...base, text, state, ...timing, ...(usage ? { usage } : {}) };
}
export function c7Platform(
  transport: Platform,
  origin: string,
  token: string,
  request = fetch,
): Ports['platform'] {
  if (!token) throw Error('missing internal token');
  const options = {
    baseUrl: matrixOrigin(origin),
    token,
    fetch: ((url, init) =>
      request(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) })) as typeof fetch,
  };
  const snapshot = createC7SnapshotClient(options),
    source = createC7DeltaSource(options);
  return {
    submit: (...args) => transport.submit(...args),
    lookup: (id) => transport.lookup(id),
    ...(transport.stop ? { stop: (id: string, run: string) => transport.stop!(id, run) } : {}),
    async baseline(session) {
      const s = await snapshot.fetch(session);
      if (s.resyncRequired || s.sessionId !== session) throw Error('snapshot mismatch');
      return String(s.cursor);
    },
    async read(run, after, session) {
      if (!session || after === null || !/^\d+$/.test(after) || !Number.isSafeInteger(Number(after)))
        throw Error('missing checkpoint');
      return projectPage(run, after, await source.read(session, Number(after), 100));
    },
  };
}

// The platform team supplies the endpoints and wire codec after D1/D3 approval.
export function platformHttp(
  origin: string,
  token: string,
  codec: {
    encode(
      action: 'submit' | 'lookup' | 'stop',
      input: { requestId: string; sessionId?: string; prompt?: string; runId?: string },
    ): { path: string; body: unknown };
    receipt(raw: unknown): Awaited<ReturnType<Platform['lookup']>>;
    stopped(raw: unknown, requestId: string): { runId: string; confirmed: boolean };
  },
  request = fetch,
): Platform {
  const base = matrixOrigin(origin);
  const call = async (...args: Parameters<typeof codec.encode>) => {
    const { path, body } = codec.encode(...args);
    const url = new URL(path, base);
    if (!token || url.origin !== base || url.username || url.password || url.hash)
      throw Error('untrusted route');
    const res = await request(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Error('platform unconfirmed');
    return res.json();
  };
  async function result(action: 'submit' | 'lookup', data: Parameters<typeof codec.encode>[1]) {
    const receipt = codec.receipt(await call(action, data));
    if (
      receipt.kind === 'accepted' &&
      (receipt.requestId !== data.requestId || typeof receipt.runId !== 'string' || !receipt.runId.trim())
    )
      return { kind: 'unknown' } as const;
    return receipt;
  }
  return {
    submit: (requestId, sessionId, prompt) => result('submit', { requestId, sessionId, prompt }),
    lookup: (requestId) => result('lookup', { requestId }),
    async stop(requestId, runId) {
      const r = codec.stopped(await call('stop', { requestId, runId }), requestId);
      return { runId, confirmed: r.runId === runId && r.confirmed === true };
    },
  };
}

type FilePort = ReturnType<NonNullable<Ports['files']>>;
export function matrixPorts(
  cfg: Config,
  origin: string,
  token: string,
  allowed: (w: Work) => Promise<boolean>,
  request = fetch,
  device?: (w: Work) => {
    send: Ports['send'];
    files: NonNullable<FilePort['device']>;
    reaction: NonNullable<Parameters<typeof interact>[4]['encryptedReaction']>;
  },
) {
  const base = matrixOrigin(origin),
    enc = encodeURIComponent;
  function room(w: Work) {
    const policy = cfg.rooms[w.room];
    if (!token || w.org !== cfg.org || !policy?.agents.includes(w.agent)) throw Error('invalid target');
    return policy;
  }
  async function api(w: Work, method: string, path: string, payload: unknown, mime = 'application/json') {
    room(w);
    if (!(await allowed(w))) throw Error('unauthorized');
    const res = await request(base + '/_matrix/' + path + '?user_id=' + enc(w.agent), {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': mime },
      body: Buffer.isBuffer(payload) ? new Uint8Array(payload) : JSON.stringify(payload),
    });
    if (!res.ok) throw Error('matrix request failed');
    return (await res.json()) as Record<string, unknown>;
  }
  const root = (w: Work) => 'client/v3/rooms/' + enc(w.room) + '/';
  async function sendContent(w: Work, txn: string, content: Record<string, unknown>) {
    if (room(w).encrypted || !txn) throw Error('plaintext forbidden');
    const data = await api(w, 'PUT', root(w) + 'send/m.room.message/' + enc(txn), {
      ...content,
      ...(w.thread ? { 'm.relates_to': { rel_type: 'm.thread', event_id: w.thread } } : {}),
    });
    if (typeof data.event_id !== 'string' || !/^\$\S+$/.test(data.event_id)) throw Error('missing receipt');
    return data.event_id;
  }
  const send: Ports['send'] = async (w, body, txn) => {
    if (!room(w).encrypted) return sendContent(w, txn, { msgtype: 'm.text', body });
    if (!device || !(await allowed(w))) throw Error('trusted device required');
    return device(w).send(w, body, txn);
  };
  const files = (w: Work): FilePort => ({
    allowed: () => allowed(w),
    async upload(file) {
      if (room(w).encrypted) throw Error('plaintext forbidden');
      const data = await api(w, 'POST', 'media/v3/upload', file.bytes, file.mime);
      if (typeof data.content_uri !== 'string') throw Error('missing upload reference');
      return { mxc: data.content_uri };
    },
    send: (upload, txn, file) =>
      sendContent(w, txn, {
        msgtype: 'm.file',
        body: file.name,
        filename: file.name,
        url: upload.mxc,
        info: { mimetype: file.mime, size: file.bytes.length },
      }),
    ...(room(w).encrypted && device ? { device: device(w).files } : {}),
  });
  async function interaction(
    w: Work,
    action: Parameters<typeof interact>[3],
    audit: (reason: string) => void,
  ) {
    room(w);
    return interact(cfg, w.room, w.agent, action, {
      audit,
      allowed: () => allowed(w),
      ...(room(w).encrypted && device ? { encryptedReaction: device(w).reaction } : {}),
      async as(a) {
        if (a.kind === 'typing')
          await api(w, 'PUT', root(w) + 'typing/' + enc(w.agent), { typing: a.on, timeout: a.on ? 5000 : 0 });
        else if (a.kind === 'read') await api(w, 'POST', root(w) + 'receipt/m.read/' + enc(a.event), {});
        else
          await api(w, 'PUT', root(w) + 'send/m.reaction/' + enc(a.txn), {
            'm.relates_to': { rel_type: 'm.annotation', event_id: a.event, key: a.emoji },
          });
      },
    });
  }
  async function history(w: Work, id: string) {
    if (room(w).encrypted || !/^\$\S+$/.test(id) || !(await allowed(w))) return null;
    const response = await request(
      base + '/_matrix/' + root(w) + 'event/' + enc(id) + '?user_id=' + enc(w.agent),
      {
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
        headers: { Authorization: 'Bearer ' + token },
      },
    );
    if (!response.ok) return null;
    const event = (await response.json()) as {
      room_id: string;
      event_id: string;
      type: string;
      content?: { msgtype?: string; body?: unknown; 'm.relates_to'?: { rel_type: string; event_id: string } };
    };
    const c = event.content,
      rel = c?.['m.relates_to'];
    if (
      event.room_id !== w.room ||
      event.event_id !== id ||
      event.type !== 'm.room.message' ||
      c?.msgtype !== 'm.text' ||
      typeof c.body !== 'string' ||
      rel?.rel_type === 'm.replace' ||
      (rel?.rel_type === 'm.thread' ? rel.event_id : null) !== w.thread
    )
      return null;
    return c.body;
  }
  return { send, files, interaction, history };
}

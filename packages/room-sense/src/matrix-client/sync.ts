import type { MatrixEvent } from '../../../gateway/src/http.js';
import type { Config } from '../config.js';
import type { TrustedDevice } from './crypto.js';
import { canonical, hash } from '../inbox.js';
import { discover, updateFacts, fingerprint, type Facts, type Discovery } from './policy.js';
import { MatrixApi, MatrixFailure, nonempty, object, type Json } from './api.js';
type RoomState = {
  facts?: Facts;
  scope?: string;
  review?: number;
  verified?: number;
  missingKeys?: number;
  waiting?: MatrixEvent[];
  last?: string;
  frozen?: string;
  gap?: { anchor: string; from: string; pending: MatrixEvent[]; pages: number };
};
export type Checkpoint = {
  since?: string;
  rooms: Record<string, RoomState>;
  reset?: boolean;
  policy?: string;
};
export interface Entry {
  event: MatrixEvent;
  silent: boolean;
  baseline: boolean;
  txn?: string;
}
export function events(raw: unknown, room: string): MatrixEvent[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw Error('invalid event list');
  return raw.map((x) => {
    const e = object(x);
    if (
      (e.room_id !== undefined && e.room_id !== room) ||
      !nonempty(e.event_id) ||
      !e.event_id.startsWith('$') ||
      !nonempty(e.sender) ||
      !nonempty(e.type)
    )
      throw Error('invalid room event');
    const content = { ...object(e.content) };
    if (e.type === 'm.room.message') {
      const rel = content['m.relates_to'] as Json | undefined;
      if (rel?.['m.in_reply_to'] && typeof content.body === 'string') {
        content.body = content.body.replace(/^(?:>[^\n]*\n)+\r?\n/u, '');
        delete content.formatted_body;
      }
      const reply = (rel?.['m.in_reply_to'] as Json | undefined)?.event_id;
      if (
        (rel?.rel_type === 'm.thread' &&
          (!nonempty(rel.event_id) || !/^\$\S+$/.test(rel.event_id) || rel.event_id === e.event_id)) ||
        (rel &&
          typeof rel === 'object' &&
          'm.in_reply_to' in rel &&
          (!nonempty(reply) || !/^\$\S+$/.test(reply) || reply === e.event_id))
      ) {
        // A malformed relation must not poison the account cursor or fall back to a room-wide question.
        return {
          room_id: room,
          event_id: e.event_id,
          type: 'invalid.relation',
          sender: e.sender,
          content: {},
        };
      }
    }
    const normalized = {
      room_id: room,
      event_id: e.event_id,
      sender: e.sender,
      type: e.type,
      content,
      ...(Number.isSafeInteger(e.origin_server_ts) ? { origin_server_ts: e.origin_server_ts as number } : {}),
      ...(typeof e.state_key === 'string' ? { state_key: e.state_key } : {}),
      ...(typeof e.redacts === 'string' ? { redacts: e.redacts } : {}),
    };
    if (JSON.stringify(normalized).includes('\\u0000')) throw Error('invalid text');
    if (e.unsigned && object(e.unsigned).redacted_because && e.state_key === undefined) {
      return {
        ...normalized,
        type: 'm.room.redaction',
        event_id: '$removed-' + e.event_id,
        content: { redacts: e.event_id },
      };
    }
    return normalized;
  });
}
function protect(es: MatrixEvent[], state: RoomState, agent: string) {
  for (const e of es) {
    if (e.type === 'm.room.encryption' || e.type === 'm.room.encrypted') {
      state.frozen = 'encrypted';
      return;
    }
    if (
      state.frozen !== 'encrypted' &&
      e.type === 'm.room.member' &&
      'state_key' in e &&
      e.state_key === agent &&
      e.content.membership !== 'join'
    )
      state.frozen = 'membership';
  }
}
async function recover(api: MatrixApi, room: string, state: RoomState) {
  const gap = state.gap!;
  const params = new URLSearchParams({ from: gap.from, dir: 'b', limit: '100' });
  let page: Json;
  try {
    page = await api.call('v3/rooms/' + encodeURIComponent(room) + '/messages?' + params);
  } catch (e) {
    if (!(e instanceof MatrixFailure) || ![400, 403, 404].includes(e.status)) throw e;
    state.frozen = 'unrecoverable';
    delete state.gap;
    return [];
  }
  if (!Array.isArray(page.chunk)) throw Error('invalid gap page');
  const history = events(page.chunk, room);
  const index = history.findIndex((e) => e.event_id === gap.anchor);
  if (index >= 0) {
    delete state.gap;
    return history.slice(0, index).reverse();
  }
  if (!nonempty(page.end) || page.end === gap.from) {
    state.frozen = 'unrecoverable';
    delete state.gap;
  } else gap.from = page.end;
  return history.reverse();
}
export async function nextBatch(
  api: MatrixApi,
  cfg: Config,
  old: Checkpoint,
  observer?: { room: string; business?: boolean; device: Pick<TrustedDevice, 'receive' | 'decrypt'> },
) {
  const next = structuredClone(old),
    agent = api.account.agent,
    entries: Entry[] = [],
    discovery: Discovery[] = [],
    ephemeral: Json[] = [];
  const allowed = (id: string) => Object.hasOwn(cfg.rooms, id) && cfg.rooms[id]!.agents.includes(agent);
  const policy = hash(
    (observer?.business ? 'crypto-business:' : observer ? 'crypto:' : '') +
      canonical(
        Object.entries(cfg.rooms)
          .filter(([id]) => allowed(id))
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
  );
  if (old.policy !== policy) {
    if (
      old.reset &&
      Object.keys(old.rooms).length > 0 &&
      Object.entries(old.rooms).every(
        ([id, s]) => !allowed(id) || (cfg.rooms[id]?.client?.version ?? 0) > (s.review ?? 0),
      )
    )
      delete next.reset;
    delete next.since;
    next.policy = policy;
    for (const [id, s] of Object.entries(next.rooms)) {
      // A change of mode or policy cannot promote pending observation traffic to business work.
      delete s.waiting;
      if (!allowed(id)) delete next.rooms[id];
      else if (s.frozen !== 'encrypted' && (cfg.rooms[id]?.client?.version ?? 0) > (s.review ?? 0))
        delete next.rooms[id];
      else if (
        s.scope &&
        s.facts &&
        s.scope !== fingerprint(cfg.rooms[id]!, s.facts) &&
        s.frozen !== 'encrypted'
      )
        s.frozen = 'review_required';
    }
  }
  const pending = Object.entries(next.rooms).find(([id, s]) => allowed(id) && s.gap && !s.frozen);
  if (pending) {
    const [room, state] = pending;
    const gap = state.gap!;
    const page = await recover(api, room, state);
    protect(page, state, agent);
    // Older pages arrive in reverse order. Keep them in the sealed checkpoint until
    // the anchor is proven, then publish the entire interval in chronological order.
    gap.pending.unshift(...page);
    if (
      ++gap.pages > 40 ||
      gap.pending.length > 4000 ||
      Buffer.byteLength(JSON.stringify(gap.pending)) > 8 * 1024 * 1024
    )
      state.frozen = 'gap_limit';
    if (state.frozen) delete state.gap;
    if (!state.gap && !state.frozen)
      for (const event of gap.pending) entries.push({ event, silent: true, baseline: false });
    return { next, entries, discovery, ephemeral };
  }
  let batch: Json;
  try {
    batch = await api.sync(next.since);
  } catch (e) {
    if (
      !old.since ||
      !(e instanceof MatrixFailure) ||
      e.status !== 400 ||
      !['M_UNKNOWN_POS', 'M_INVALID_PARAM', 'M_UNKNOWN_SINCE'].includes(e.code)
    )
      throw e;
    delete next.since;
    next.reset = true;
    return { next, entries, discovery, ephemeral };
  }
  if (!nonempty(batch.next_batch)) throw Error('missing sync token');
  if (observer) await observer.device.receive(batch);
  const initial = !next.since;
  next.since = batch.next_batch;
  const rooms = object(batch.rooms ?? {}),
    joined = object(rooms.join ?? {}),
    left = object(rooms.leave ?? {});
  discovery.push(...discover(rooms, cfg, agent));
  if (
    observer &&
    next.rooms[observer.room]?.waiting &&
    !initial &&
    !Object.hasOwn(joined, observer.room) &&
    !Object.hasOwn(left, observer.room)
  ) {
    joined[observer.room] = {};
    discovery.push({ room: observer.room, status: 'joined' });
  }
  if (initial)
    for (const id of Object.keys(next.rooms))
      if (!Object.hasOwn(joined, id) && !next.rooms[id]?.frozen) delete next.rooms[id];
  for (const room of Object.keys(left))
    if (allowed(room) && next.rooms[room]?.frozen !== 'encrypted')
      next.rooms[room] = { frozen: 'left', review: cfg.rooms[room]!.client?.version ?? 0 };
  for (const [room, raw] of Object.entries(joined)) {
    if (!allowed(room) || Object.hasOwn(left, room)) continue;
    const value = object(raw),
      timeline = object(value.timeline ?? {}),
      state = (next.rooms[room] ??= {});
    const baseline = initial || !old.rooms[room];
    const items = events(timeline.events, room);
    const receipts = new Map<string, string>();
    for (const raw of (timeline.events ?? []) as Json[]) {
      const txn = (raw.unsigned as Json | undefined)?.transaction_id;
      if (raw.sender === agent && nonempty(txn) && nonempty(raw.event_id)) receipts.set(raw.event_id, txn);
    }
    const receipt = (e: MatrixEvent) => (receipts.has(e.event_id) ? { txn: receipts.get(e.event_id)! } : {});
    const facts = events(object(value.state ?? {}).events, room);
    state.review ??= cfg.rooms[room]!.client?.version ?? 0;
    if (observer?.room === room && cfg.rooms[room]!.encrypted) {
      if (state.frozen && state.frozen !== 'encrypted' && !state.waiting) continue;
      const policy = cfg.rooms[room]!;
      if (!baseline && timeline.limited === true) {
        delete state.waiting;
        state.frozen = 'discontinuous';
        continue;
      }
      const f: Facts = baseline ? { members: {} } : (state.facts ?? { members: {} });
      const changes = [...facts, ...items].filter(
        (e) => e.type !== 'm.room.encryption' && e.type !== 'm.room.encrypted',
      );
      const reason = updateFacts(f, changes, agent, room, policy);
      const { state: current } = await api.call('v3/rooms/' + encodeURIComponent(room) + '/state');
      const now: Facts = { members: {} };
      if (
        reason ||
        !Array.isArray(current) ||
        current.filter((e) => e.type === 'm.room.encryption').length !== 1 ||
        !current.some(
          (e) =>
            e.type === 'm.room.encryption' &&
            e.state_key === '' &&
            e.content?.algorithm === 'm.megolm.v1.aes-sha2',
        ) ||
        updateFacts(
          now,
          current.filter((e) => e.type !== 'm.room.encryption'),
          agent,
          room,
          policy,
        ) ||
        fingerprint(policy, now) !== fingerprint(policy, f) ||
        (!baseline && state.scope !== fingerprint(policy, f))
      ) {
        delete state.waiting;
        state.frozen = reason ?? 'state_changed';
        continue;
      }
      state.facts = f;
      state.scope = fingerprint(policy, f);
      delete state.frozen;
      if (!baseline && !next.reset) {
        const pending = [
          ...(state.waiting ?? []),
          ...items.filter(
            (e) => e.type === 'm.room.redaction' || (e.type === 'm.room.encrypted' && f.members[e.sender]),
          ),
        ];
        delete state.waiting;
        const verified: Entry[] = [];
        for (const event of pending) {
          try {
            const plain =
              event.type === 'm.room.redaction'
                ? event
                : events([{ ...event, ...(await observer.device.decrypt(room, { ...event })) }], room)[0]!;
            const ts = plain.origin_server_ts;
            verified.push({
              event: plain,
              ...receipt(event),
              baseline: false,
              silent: !ts || ts > Date.now() + 5000 || Date.now() - ts >= 20000,
            });
          } catch {
            state.missingKeys = (state.missingKeys ?? 0) + 1;
            state.frozen = 'decryption_failed';
            if (
              state.missingKeys < 4 &&
              pending.length <= 100 &&
              Buffer.byteLength(JSON.stringify(pending)) <= 2097152
            )
              state.waiting = pending;
            break;
          }
        }
        if (!state.frozen) {
          state.verified = (state.verified ?? 0) + verified.length;
          delete state.missingKeys;
          if (observer.business) entries.push(...verified);
        }
      }
      const item = discovery.find((d) => d.room === room);
      if (item) item.status = state.frozen ?? (state.verified ? 'crypto_verified' : 'crypto_baseline');
      continue;
    }
    if (cfg.rooms[room]!.encrypted) state.frozen = 'encrypted';
    protect([...facts, ...items], state, agent);
    if (state.frozen) continue;
    const limited = timeline.limited === true;
    const policyRoom = cfg.rooms[room]!;
    if (policyRoom.client || policyRoom.directMember) {
      const f: Facts = baseline ? { members: {} } : (state.facts ?? { members: {} });
      const before = state.scope;
      state.review = policyRoom.client?.version ?? 0;
      const reason = updateFacts(f, [...facts, ...items], agent, room, policyRoom);
      state.facts = f;
      state.scope = fingerprint(policyRoom, f);
      if (reason || (!baseline && (limited || before !== state.scope))) {
        state.frozen = reason ?? (limited ? 'discontinuous' : 'state_changed');
        continue;
      }
    }
    const transient = object(value.ephemeral ?? {}).events;
    if (Array.isArray(transient))
      for (const e of transient)
        if (
          e?.type === 'm.typing' &&
          Array.isArray(e.content?.user_ids) &&
          (!e.room_id || e.room_id === room)
        )
          ephemeral.push({ type: 'm.typing', room_id: room, content: { user_ids: e.content.user_ids } });
    if (limited && !baseline && !items.some((e) => e.event_id === state.last)) {
      if (!state.last || !nonempty(timeline.prev_batch)) state.frozen = 'unrecoverable';
      else state.gap = { anchor: state.last, from: timeline.prev_batch, pending: items, pages: 0 };
    }
    if (items.length) state.last = items.at(-1)!.event_id;
    if (state.gap || state.frozen) continue;
    for (const event of items) {
      const silent =
        baseline ||
        limited ||
        !!next.reset ||
        !event.origin_server_ts ||
        event.origin_server_ts > Date.now() + 5000 ||
        Date.now() - event.origin_server_ts >= 20000;
      entries.push({
        event,
        ...receipt(event),
        silent,
        baseline: baseline && event.type !== 'm.room.redaction',
      });
    }
  }
  if (!initial && old.since === next.since && entries.length) throw Error('stale checkpoint');
  return { next, entries, discovery, ephemeral };
}

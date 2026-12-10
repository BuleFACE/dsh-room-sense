import type { Config, Room } from '../config.js';
import { canonical, hash } from '../inbox.js';
import { authorizeMember } from '../controls.js';
import type { Database } from '../db.js';
import type { Work } from '../planner.js';
import { object, nonempty, type Json } from './api.js';

export type Facts = {
  members: Record<string, string>;
  power?: { id: string; message: number; reaction: number; own: number };
  history?: string;
};
export type Discovery = { room: string; status: string; inviter?: string };
export function discover(rooms: Json, cfg: Config, agent: string) {
  const result = new Map<string, Discovery>();
  for (const [section, status] of [
    ['invite', 'invited'],
    ['join', 'joined'],
    ['leave', 'left'],
  ] as const) {
    for (const [room, value] of Object.entries(object(rooms[section] ?? {}))) {
      if (!/^![^\s/\\?#\0]+$/.test(room) || Buffer.byteLength(room) > 255) continue;
      if (section !== 'invite') {
        result.set(room, { room, status });
        continue;
      }
      const events = object(object(value).invite_state ?? {}).events;
      if (!Array.isArray(events)) continue;
      const own = events.filter((e) => e?.type === 'm.room.member' && e.state_key === agent);
      const e = own[0];
      if (
        own.length !== 1 ||
        e.content?.membership !== 'invite' ||
        !nonempty(e.sender) ||
        !/^@[^\s:]+:\S+$/.test(e.sender) ||
        (e.room_id !== undefined && e.room_id !== room)
      )
        continue;
      const policy = cfg.rooms[room];
      const approved =
        policy?.client?.inviter === e.sender &&
        policy?.agents.length === 1 &&
        policy.agents[0] === agent &&
        !policy.encrypted &&
        !events.some((x) => x?.type === 'm.room.encryption');
      result.set(room, { room, status: approved ? 'approved' : status, inviter: e.sender });
    }
  }
  return [...result.values()];
}
function level(value: unknown, fallback = 0) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value)) throw Error('invalid power level');
  return value as number;
}
export function updateFacts(f: Facts, events: unknown[], agent: string, room: string, policy: Room) {
  if (
    events.some((e) => (e as Json)?.type === 'm.room.encryption' || (e as Json)?.type === 'm.room.encrypted')
  )
    return 'encrypted';
  for (const raw of events) {
    const e = object(raw);
    if (e.room_id !== undefined && e.room_id !== room) return 'wrong_room';
    if (!['m.room.member', 'm.room.power_levels', 'm.room.history_visibility'].includes(String(e.type)))
      continue;
    if (!nonempty(e.event_id) || typeof e.state_key !== 'string') return 'unknown_state';
    const c = object(e.content);
    if (e.type === 'm.room.member') {
      if (!/^@[^\s:]+:\S+$/.test(e.state_key)) return 'unknown_member';
      if (c.membership === 'join') {
        if (policy.directMember && ![agent, policy.directMember].includes(e.state_key))
          return 'direct_changed';
        if (
          policy.client &&
          !policy.agents.includes(e.state_key) &&
          !policy.client.members.includes(e.state_key)
        )
          return 'audience';
        f.members[e.state_key] = e.event_id;
      } else {
        if (e.state_key === agent || (policy.directMember === e.state_key && f.members[e.state_key]))
          return 'membership';
        delete f.members[e.state_key];
      }
    } else if (e.state_key === '') {
      if (e.type === 'm.room.history_visibility') {
        if (c.history_visibility !== 'joined') return 'history';
        f.history = e.event_id;
      } else {
        const levels = object(c.events ?? {}),
          users = object(c.users ?? {});
        f.power = {
          id: e.event_id,
          own: level(users[agent], level(c.users_default)),
          message: level(
            levels[policy.encrypted ? 'm.room.encrypted' : 'm.room.message'],
            level(c.events_default),
          ),
          reaction: level(levels['m.reaction'], level(c.events_default)),
        };
      }
    }
  }
  const expected = policy.client
    ? [...policy.agents, ...policy.client.members]
    : policy.directMember
      ? [agent, policy.directMember]
      : null;
  if (
    expected &&
    (expected.length !== Object.keys(f.members).length || expected.some((id) => !f.members[id]))
  )
    return 'audience';
  if (policy.client && (!f.history || !f.power || f.power.own < f.power.message)) return 'permissions';
}
export const fingerprint = (policy: Room, f: Facts) => hash(canonical([policy, f]));
export async function localGrant(db: Database, cfg: Config, w: Work, scope: string, production = false) {
  const room = cfg.rooms[w.room]!,
    p = room.client;
  const proactive = production && p?.production && p.proactive;
  if (
    !p ||
    !p.members.includes(w.sender) ||
    (room.encrypted && !production) ||
    !w.sources.length ||
    ((w.proactive || w.claim) && !proactive)
  )
    throw Error('unapproved request');
  const { rows } = await db.transaction((tx) =>
    tx.query<{
      id: string;
      thread_root: string | null;
      sender: string;
      reply_to: string | null;
      eligible: boolean;
      msgtype: string;
      reason: string;
    }>(
      `SELECT e.id,e.thread_root,e.sender,e.reply_to,v.eligible,a.reason,e.content->>'msgtype' AS msgtype FROM sense.client_visibility v
    JOIN sense.room_event e USING(org,room,id) LEFT JOIN sense.attention_log a USING(org,room,id,agent,revision)
    WHERE v.org=$1 AND v.room=$2 AND v.agent=$3 AND v.scope=$4 AND e.level=$5 AND e.revision=1
    AND e.kind='m.room.message' AND e.decrypted AND NOT e.removed AND e.replaces IS NULL
    AND e.channel='device' AND e.sender=ANY($7::text[]) AND ((e.content->>'msgtype'='m.text' AND e.attachments='[]')
      OR ($8 AND e.content->>'msgtype'='m.file' AND e.attachments<>'[]' AND e.sender=$9))
    AND (e.thread_root IS NOT DISTINCT FROM $6 OR (e.id=$6 AND e.thread_root IS NULL))
    AND NOT EXISTS(SELECT 1 FROM sense.room_event x WHERE x.org=e.org AND x.room=e.room AND x.replaces=e.id AND x.sender=e.sender AND NOT x.removed)
    ORDER BY (e.id=$6) DESC,e.stream_order DESC LIMIT 500`,
      [
        w.org,
        w.room,
        w.agent,
        scope,
        room.level,
        w.thread,
        [...room.agents, ...p.members],
        p.media?.includes('analyze') ?? false,
        w.sender,
      ],
    ),
  );
  // Baseline quotes may supply context, but only live eligible events can trigger work.
  const visible = new Map(rows.map((r) => [r.id, r]));
  if (w.thread && visible.get(w.thread)?.msgtype !== 'm.text') throw Error('unverified thread root');
  let mention = false;
  const historical = new Set<string>();
  if (production && p.history && !room.encrypted) {
    const ids = w.sources.map(([id]) => visible.get(id)?.reply_to).filter((id) => id && !visible.has(id));
    if (ids.length) {
      const refs = await db.transaction((tx) =>
        tx.query<{ id: string }>(
          `SELECT id FROM sense.client_visibility WHERE org=$1 AND room=$2 AND agent=$3 AND scope=$4
          AND id=ANY($5::text[]) AND NOT eligible`,
          [w.org, w.room, w.agent, scope, ids],
        ),
      );
      for (const r of refs.rows) historical.add(r.id);
    }
  }
  for (const [id, rev] of w.sources) {
    const r = visible.get(id);
    if (
      !r?.eligible ||
      r.sender !== w.sender ||
      rev !== 1 ||
      r.thread_root !== w.thread ||
      (r.reply_to && !visible.has(r.reply_to) && !historical.has(r.reply_to))
    )
      throw Error('unverified source');
    if (r.reason === 'mention' && r.msgtype === 'm.text') mention = true;
  }
  if (!mention && !w.proactive) throw Error('mention required');
  return {
    ...authorizeMember(cfg, w, {
      org: w.org,
      room: w.room,
      agent: w.agent,
      requester: w.sender,
      thread: w.thread,
      version: p.version,
      members: new Set([...p.members, ...room.agents]),
      memberEvents: new Set([...visible.keys(), ...historical]),
      agentEvents: new Set([...visible.keys(), ...historical]),
      modelLevels: [room.level],
      audienceLevels: [room.level],
      actions: ['reply', ...(proactive ? ['claim' as const] : []), ...(p.media ?? [])],
      observing: false,
    }),
    clientScope: scope,
  };
}

import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { policyFor } from './governor.js';
import { calibrate, recommendThreshold } from './scoring.js';
import { resumeReview } from './controls.js';
import { block, scoped, type Work } from './planner.js';
import { overview, taskRequest } from './operations.js';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/app.css', ['app.css', 'text/css']],
]);
export function adminServer(db: Database, config: Config, token: string, activeRooms: string[] = []) {
  if (token.length < 24) throw Error('short admin token');
  const expected = Buffer.from('Bearer ' + token);
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    );
    function reply(code: number, data: unknown = {}) {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const asset = assets.get(url.pathname);
      const get = req.method === 'GET';
      if (get && asset) {
        const bytes = await readFile('dist/admin/' + asset[0]);
        res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' }).end(bytes);
        return;
      }
      const actual = Buffer.from(req.headers.authorization ?? '');
      if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) return reply(401);
      const [, prefix, kind, encoded, op] = url.pathname.split('/');
      if (prefix !== 'admin' && prefix !== 'tasks') return reply(404);
      if (get && url.pathname === '/admin/rooms') return reply(200, Object.keys(config.rooms));
      if (get && url.pathname === '/admin/client-status') {
        const report = await db.transaction(async (tx) => {
          const accounts = await tx.query(
            `SELECT s.agent,s.generation,s.status,s.errors,s.gaps,s.last_sync,
          (SELECT count(*)::int FROM sense.client_delivery d WHERE d.org=s.org AND d.agent=s.agent AND d.event_id IS NULL) AS pending,
          (SELECT count(*)::int FROM sense.event_outbox o WHERE o.payload->>'org'=s.org AND o.payload->>'client_agent'=s.agent AND o.published_at IS NULL) AS backlog
          FROM sense.client_session s WHERE s.org=$1 ORDER BY s.agent`,
            [config.org],
          );
          const rooms = await tx.query<{
            room: string;
            agent: string;
            status: string;
            inviter: string | null;
            reason: string | null;
            version: string | null;
          }>(
            `SELECT r.agent,r.room,r.status,r.inviter,f.reason,f.version
          FROM sense.client_room r LEFT JOIN sense.client_freeze f USING(org,agent,room)
          WHERE r.org=$1 ORDER BY r.updated_at DESC LIMIT 500`,
            [config.org],
          );
          return {
            accounts: accounts.rows,
            rooms: rooms.rows.map((r) => {
              const policy = config.rooms[r.room],
                approved = policy?.agents.includes(r.agent),
                p = approved ? policy?.client : undefined;
              const frozen = r.reason === 'encrypted' || (Number(r.version) >= (p?.version ?? 0) && r.reason);
              return {
                agent: r.agent,
                room: r.room,
                status: frozen ? r.reason : r.status,
                inviter: r.inviter,
                version: p?.version ?? null,
                members: p?.members.length ?? 0,
                actions:
                  p && activeRooms.includes(r.room) && !frozen && r.status === 'joined'
                    ? ['reply', ...(p.media ?? []), ...(p.interactions ?? [])]
                    : [],
              };
            }),
          };
        });
        return reply(200, report);
      }
      if (get && url.pathname === '/admin/client-rooms')
        return reply(
          200,
          (
            await db.transaction((tx) =>
              tx.query(
                'SELECT agent,room,status,inviter,updated_at FROM sense.client_room WHERE org=$1 ORDER BY updated_at DESC LIMIT 500',
                [config.org],
              ),
            )
          ).rows,
        );
      const room =
        kind === 'rooms' ? decodeURIComponent(encoded ?? '') : (url.searchParams.get('room') ?? '');
      if (prefix !== 'tasks' && !Object.hasOwn(config.rooms, room)) return reply(404);
      const policy = config.rooms[room]!,
        org = config.org;
      const key = [org, room];
      let data: Record<string, unknown> = {};
      if (!get) {
        let raw = '';
        req.setEncoding('utf8');
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 4096) return reply(413);
        }
        try {
          data = JSON.parse(raw);
        } catch {
          return reply(400);
        }
        if (!data || typeof data !== 'object') return reply(400);
      }
      if (prefix === 'tasks' || kind === 'tasks') {
        const response = await taskRequest(
          db,
          config,
          req.method ?? '',
          prefix === 'admin' ? url.pathname.slice(6) : url.pathname,
          url.searchParams,
          data,
        );
        return reply(response.code, 'data' in response ? response.data : {});
      }
      if (get && kind === 'overview') return reply(200, await overview(db, org, room));
      if (
        req.method === 'POST' &&
        kind === 'resume' &&
        typeof data.id === 'string' &&
        /^[a-f0-9]{64}$/.test(data.id)
      )
        return reply((await resumeReview(db, org, room, data.id)) ? 200 : 409);
      if (req.method === 'PUT' && kind === 'control') {
        const { paused, daily_limit } = data;
        const taskLimit = data.task_token_limit;
        if (
          taskLimit !== undefined &&
          (typeof taskLimit !== 'number' || !Number.isSafeInteger(taskLimit) || taskLimit < 1)
        )
          return reply(400);
        if (
          typeof paused !== 'boolean' ||
          typeof daily_limit !== 'number' ||
          !Number.isSafeInteger(daily_limit) ||
          daily_limit < 0 ||
          daily_limit > 2147483647
        )
          return reply(400);
        await db.transaction(async (tx) => {
          await tx.query(
            'INSERT INTO sense.room_control AS c(org,room,paused,daily_limit,task_token_limit) VALUES($1,$2,$3,$4,$5) ON CONFLICT(org,room) DO UPDATE SET paused=$3,daily_limit=$4,task_token_limit=coalesce($5,c.task_token_limit)',
            [...key, paused, daily_limit, taskLimit ?? null],
          );
          if (paused) {
            const active = await tx.query<Work>(
              "SELECT * FROM sense.work WHERE org=$1 AND room=$2 AND state NOT IN ('sent','blocked') ORDER BY id FOR UPDATE",
              key,
            );
            for (const job of active.rows) await block(scoped(tx), job, 'paused');
          }
          await tx.query(
            "INSERT INTO sense.operation_log(org,room,kind,ref,outcome) VALUES($1,$2,'control','room',$3)",
            [...key, paused ? 'paused' : 'unpaused'],
          );
        });
        return reply(200, { paused, daily_limit });
      }
      if (get && kind === 'metrics') {
        const { counts } = await overview(db, org, room);
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
        res.end(
          Object.entries(counts)
            .map(([k, n]) => 'room_sense_' + k + ' ' + Number(n) + '\n')
            .join(''),
        );
        return;
      }
      if (kind === 'rooms' && op === 'config' && (get || req.method === 'PUT')) {
        if (!get) {
          const { threshold, quota } = data;
          if (
            Object.keys(data).some((k) => !['threshold', 'quota'].includes(k)) ||
            typeof threshold !== 'number' ||
            !Number.isFinite(threshold) ||
            threshold < 0 ||
            threshold > 1 ||
            typeof quota !== 'number' ||
            !Number.isInteger(quota) ||
            quota < 0 ||
            quota > 100
          )
            return reply(400);
          await db.transaction(async (tx) => {
            await tx.query(
              `INSERT INTO sense.room_policy VALUES($1,$2,$3,$4)
            ON CONFLICT(org,room) DO UPDATE SET threshold=$3,quota=$4`,
              [...key, threshold, quota],
            );
            await tx.query(
              "INSERT INTO sense.operation_log(org,room,kind,ref,outcome) VALUES($1,$2,'policy','config','updated')",
              key,
            );
          });
        }
        return reply(200, {
          ...policy,
          observing: !activeRooms.includes(room),
          ...(await db.transaction((tx) => policyFor(tx, { org, room }))),
        });
      }
      if (get && kind === 'rooms' && op === 'digest') {
        const result = await db.transaction((tx) =>
          tx.query(
            `SELECT f.kind, f.recorded_at, e.stream_order AS source
          FROM sense.room_fact f JOIN sense.room_event e ON (f.org,f.room,f.valid_from)=(e.org,e.room,e.id)
          WHERE f.org=$1 AND f.room=$2 AND f.valid_to IS NULL AND NOT e.removed
          AND NOT EXISTS(SELECT FROM sense.room_event x WHERE x.org=e.org AND x.room=e.room
          AND x.replaces=e.id AND x.sender=e.sender AND NOT x.removed)
          ORDER BY f.recorded_at DESC LIMIT 100`,
            key,
          ),
        );
        return reply(200, result.rows);
      }
      if (get && kind === 'quota') {
        const result = await db.transaction(async (tx) => {
          const counts = await tx.query(
            `SELECT count(*) AS signals,
            count(*) FILTER(WHERE reason='mention') AS mentions,
            (SELECT count(*) FROM sense.speech WHERE org=$1 AND room=$2 AND proactive
             AND sent_at>now()-interval '1 hour') AS used
            FROM sense.attention_log WHERE org=$1 AND room=$2`,
            key,
          );
          const rated = await tx.query<{ score: number; expected: boolean }>(
            `SELECT coalesce(a.soft_score,a.score) AS score,feedback AS expected
            FROM sense.attention_log a JOIN sense.room_event e USING(org,room,id,revision)
            WHERE org=$1 AND room=$2 AND feedback IS NOT NULL AND NOT e.removed
            AND reason IN ('ambient','domain') ORDER BY stream_order DESC LIMIT 10000`,
            key,
          );
          const current = await policyFor(tx, { org, room });
          return {
            ...counts.rows[0],
            ...current,
            report: calibrate(rated.rows, current.threshold),
            suggestion: recommendThreshold(rated.rows),
          };
        });
        return reply(200, result);
      }
      const agent = kind === 'agents' ? decodeURIComponent(encoded ?? '') : data.agent;
      if (typeof agent !== 'string' || !policy.agents.includes(agent)) return reply(404);
      if (get && kind === 'agents' && op === 'decisions') {
        const result = await db.transaction((tx) =>
          tx.query(
            `SELECT stream_order::text AS source,reason,score,soft_score,feedback,decision
          FROM sense.attention_log JOIN sense.room_event USING(org,room,id,revision)
          LEFT JOIN sense.event_route USING(org,room,id,revision,agent)
          WHERE org=$1 AND room=$2 AND agent=$3 AND NOT removed ORDER BY sense.room_event.stream_order DESC LIMIT 100`,
            [...key, agent],
          ),
        );
        return reply(200, result.rows);
      }
      if (req.method === 'POST' && kind === 'feedback') {
        if (
          typeof data.expected !== 'boolean' ||
          typeof data.source !== 'string' ||
          !/^\d{1,18}$/.test(data.source)
        )
          return reply(400);
        const result = await db.transaction((tx) =>
          tx.query(
            `UPDATE sense.attention_log a SET feedback=$5
          FROM sense.room_event e WHERE a.org=$1 AND a.room=$2 AND a.agent=$3
          AND (a.org,a.room,a.id,a.revision)=(e.org,e.room,e.id,e.revision)
          AND e.stream_order=$4 AND NOT e.removed RETURNING a.feedback`,
            [...key, agent, data.source, data.expected],
          ),
        );
        return reply(result.rows.length ? 200 : 404);
      }
      reply(404);
    } catch (e) {
      reply(e instanceof URIError ? 400 : 503);
    }
  });
}

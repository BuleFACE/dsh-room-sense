import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Sql, Database } from '../db.js';
import { type Config, readSetting } from '../config.js';
import { matrixOrigin } from '../device.js';
import { deviceVault } from '../secure.js';
import { keyring } from '../keys.js';
import { accounts, AuthenticationRequired, MatrixApi, MatrixFailure } from './api.js';
import { ClientSession, LostOwner } from './session.js';
import type { Ports } from '../worker.js';
import { platformPorts } from '../service.js';
import type { CryptoSettings } from './crypto.js';

export function clientSettings(cfg: Config, role: string, read = readSetting) {
  if (role !== 'observe' && role !== 'pilot' && role !== 'production') throw Error('invalid client mode');
  const origin = matrixOrigin(read('RS_MATRIX_ORIGIN'));
  const identities = accounts(read('RS_ACCOUNTS'), cfg);
  let active: string | undefined;
  if (role === 'pilot') {
    const list = JSON.parse(read('RS_ACTIVE_ROOMS'));
    if (!Array.isArray(list) || list.length !== 1 || typeof list[0] !== 'string' || identities.length !== 1)
      throw Error('single client pilot required');
    const room = cfg.rooms[list[0]];
    if (!room?.client || room.encrypted || room.agents.length !== 1 || room.level !== 'c1')
      throw Error('unapproved pilot');
    active = list[0];
  }
  const rooms: string[] =
    role === 'production' ? JSON.parse(read('RS_ACTIVE_ROOMS')) : active ? [active] : [];
  if (
    role === 'production' &&
    (!Array.isArray(rooms) ||
      !rooms.length ||
      new Set(rooms).size !== rooms.length ||
      rooms.some(
        (id) =>
          typeof id !== 'string' ||
          !cfg.rooms[id]?.client?.production ||
          (!cfg.rooms[id]!.encrypted && cfg.rooms[id]!.level !== 'c1'),
      ))
  )
    throw Error('unapproved production room');
  const cipher = keyring(JSON.parse(read('RS_KEYRING')));
  const vault = deviceVault(read('RS_VAULT_DIR'), cfg.org, cipher, async () => {
    throw Error('no legacy sync');
  });
  const crypto: CryptoSettings | undefined = process.env.RS_CRYPTO_FILE
    ? JSON.parse(read('RS_CRYPTO'))
    : undefined;
  if (
    crypto &&
    (active ||
      identities.length !== 1 ||
      identities[0]!.firstBind ||
      Object.keys(cfg.rooms).length !== 1 ||
      !cfg.rooms[crypto.room]?.encrypted ||
      !cfg.rooms[crypto.room]?.client)
  )
    throw Error('invalid dedicated crypto scope');
  if (rooms.some((id) => cfg.rooms[id]!.encrypted && crypto?.room !== id))
    throw Error('missing encrypted device');
  return { origin, identities, vault, active, cipher, crypto, rooms, production: role === 'production' };
}
export function pilotPorts(
  session: ClientSession,
  room: string,
  cipher: Ports['cipher'],
  platform: Ports['platform'],
): Ports {
  return {
    rooms: [room],
    cipher,
    explicitOnly: true,
    ...session.mediaPorts(),
    platform,
    authorize: (w) => session.authorize(w),
    send: (w, text, txn) => session.sendText(w, text, txn),
    client: true,
    signalWork: (w, phase) => session.signalWork(w, phase),
  };
}
export function productionPorts(
  sessions: ClientSession[],
  rooms: string[],
  cipher: Ports['cipher'],
  platform: Ports['platform'],
): Ports {
  const byAgent = new Map(sessions.map((s) => [s.api.account.agent, s]));
  function route(w: Parameters<Ports['authorize']>[0]) {
    const session = byAgent.get(w.agent);
    if (!session || !rooms.includes(w.room) || !session.active(w.room)) throw Error('inactive route');
    return session;
  }
  return {
    rooms,
    cipher,
    platform,
    client: true,
    proactiveAllowed: (w) => route(w).proactive(w.room),
    authorize: (w) => route(w).authorize(w),
    send: (w, text, txn) => route(w).sendText(w, text, txn),
    signalWork: (w, phase) => route(w).signalWork(w, phase),
    history: (w, id) => route(w).history(w, id),
    mediaFor: (w) => route(w).mediaPorts(w.room).media,
    files: (w) => {
      const files = route(w).mediaPorts(w.room).files;
      if (!files) throw Error('file delivery disabled');
      return files(w);
    },
  };
}
export async function claimAccounts(
  connection: Sql,
  cfg: Config,
  settings: ReturnType<typeof clientSettings>,
) {
  const locks = settings.identities
    .map((a) => JSON.stringify(['matrix-client', cfg.org, settings.origin, a.agent]))
    .sort();
  for (const key of locks) {
    const {
      rows: [row],
    } = await connection.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [key]);
    if (!row?.acquired) throw new LostOwner();
  }
}
export async function supervise(session: ClientSession, signal: AbortSignal) {
  let open = false,
    failures = 0;
  while (!signal.aborted) {
    try {
      if (!open) {
        await session.open();
        open = true;
      }
      const n = await session.poll();
      failures = 0;
      if (!n) await sleep(250, undefined, { signal });
    } catch (e) {
      if (signal.aborted || e instanceof LostOwner) return;
      const terminal =
        e instanceof AuthenticationRequired || (e instanceof MatrixFailure && [401, 403].includes(e.status));
      const status = terminal ? 'auth_required' : 'retrying';
      await session.status(status).catch(() => {});
      if (terminal) return;
      const floor = e instanceof MatrixFailure ? e.wait : 0;
      const backoff = Math.min(60000, 1000 * 2 ** Math.min(failures++, 6));
      await sleep(Math.max(floor, Math.round(backoff * (0.75 + Math.random() * 0.25))), undefined, {
        signal,
      }).catch(() => {});
    }
  }
}
export async function startStaggered<T>(items: T[], run: (item: T) => Promise<void>, signal: AbortSignal) {
  await Promise.all(
    items.map(async (item, index) => {
      if (index) await sleep(index * 1500, undefined, { signal }).catch(() => {});
      if (!signal.aborted) await run(item);
    }),
  );
}
export function clientRuntime(
  db: Database,
  cfg: Config,
  settings: ReturnType<typeof clientSettings>,
  signal: AbortSignal,
) {
  const sessions = settings.identities.map(
    (d) =>
      new ClientSession(
        db,
        cfg,
        new MatrixApi(settings.origin, d, signal),
        settings.vault,
        settings.production
          ? settings.rooms.filter((room) => cfg.rooms[room]!.agents.includes(d.agent))
          : settings.active,
        !!settings.active || settings.production,
        settings.crypto,
      ),
  );
  const server = createServer(async (req, res) => {
    const health = req.url === '/healthz';
    if (req.method !== 'GET' || (!health && req.url !== '/readyz')) {
      res.writeHead(404).end();
      return;
    }
    if (health) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      return;
    }
    const ready =
      !signal.aborted &&
      sessions.every((s) => s.ready) &&
      (await db
        .transaction((tx) => tx.query('SELECT 1 FROM sense.client_session LIMIT 1'))
        .then(
          () => true,
          () => false,
        ));
    res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ready }));
  });
  return {
    server,
    ports: settings.production
      ? productionPorts(sessions, settings.rooms, settings.cipher, platformPorts(readSetting))
      : settings.active
        ? pilotPorts(sessions[0]!, settings.active, settings.cipher, platformPorts(readSetting))
        : undefined,
    run: () =>
      startStaggered(
        sessions,
        async (s) => {
          try {
            await supervise(s, signal);
          } finally {
            s.close();
          }
        },
        signal,
      ),
  };
}

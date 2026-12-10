import { setTimeout as sleep } from 'node:timers/promises';
import type { Database } from './db.js';
import type { Config } from './config.js';
import { authorizeMember, permissionGate, type Membership } from './controls.js';
import { matrixOrigin } from './device.js';
import { matrixPorts, c7Platform, platformHttp } from './adapters.js';
import { keyring } from './keys.js';
import { workerCycle, type Ports } from './worker.js';
import type { Work } from './planner.js';
import { permits } from './material.js';
export type Mode = 'observe' | 'simulate' | 'pilot' | 'production';
export function mode(value = 'observe'): Mode {
  if (value !== 'observe' && value !== 'simulate' && value !== 'pilot' && value !== 'production')
    throw Error('invalid RS_MODE');
  return value;
}
type Read = (name: string) => string;
const list = (x: unknown): string[] => {
  if (!Array.isArray(x) || x.some((v) => typeof v !== 'string' || !v.length)) throw Error('invalid list');
  return x;
};
// Internal bridge profile. Responses must carry verified request/run association.
export function livePorts(
  db: Database,
  cfg: Config,
  role: 'pilot' | 'production',
  read: Read,
  request = fetch,
): Ports {
  const rooms = list(JSON.parse(read('RS_ACTIVE_ROOMS')));
  if (
    !rooms.length ||
    new Set(rooms).size !== rooms.length ||
    rooms.some((id) => !Object.hasOwn(cfg.rooms, id) || cfg.rooms[id]!.encrypted) ||
    (role === 'pilot' && rooms.length !== 1)
  )
    throw Error('invalid active room scope');
  const cipher = keyring(JSON.parse(read('RS_KEYRING')));
  const aclOrigin = matrixOrigin(read('RS_AUTH_ORIGIN')),
    aclToken = read('RS_AUTH_TOKEN');
  const matrix = matrixOrigin(read('RS_MATRIX_ORIGIN')),
    as = read('RS_AS_TOKEN');
  const allowed = (w: Work) =>
    w.org === cfg.org && rooms.includes(w.room) && cfg.rooms[w.room]!.agents.includes(w.agent);
  const authorize = async (w: Work) => {
    if (!allowed(w)) throw Error('outside scope');
    const res = await request(aclOrigin + '/authorize', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
      headers: { Authorization: 'Bearer ' + aclToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        org: w.org,
        room: w.room,
        agent: w.agent,
        thread: w.thread,
        requester: w.sender,
        sources: w.sources,
        requestId: w.request_id,
      }),
    });
    if (!res.ok) throw Error('authorization unavailable');
    const m = (await res.json()) as Membership & { requestId: string; expiresAt: number };
    if (
      m.requestId !== w.request_id ||
      m.observing !== false ||
      !Number.isSafeInteger(m.expiresAt) ||
      m.expiresAt <= Date.now() ||
      m.expiresAt > Date.now() + 300000
    )
      throw Error('invalid grant');
    const grant = authorizeMember(cfg, w, {
      ...m,
      members: new Set(list(m.members)),
      agentEvents: new Set(list(m.agentEvents)),
      memberEvents: new Set(list(m.memberEvents)),
      actions: list(m.actions) as Membership['actions'],
      modelLevels: list(m.modelLevels),
      audienceLevels: list(m.audienceLevels),
    });
    if (role === 'pilot') grant.allowedActions = grant.allowedActions.filter((a) => a === 'reply');
    return grant;
  };
  const platform = platformPorts(read, request);
  const out = matrixPorts(
    cfg,
    matrix,
    as,
    async (w) => allowed(w) && permits(w, await authorize(w)) && !(await permissionGate(db, w)),
    request,
  );
  return {
    rooms,
    explicitOnly: role === 'pilot',
    cipher,
    authorize,
    platform,
    send: out.send,
    history: out.history,
    ...(role === 'production'
      ? { files: out.files, media: { origin: matrix, token: read('RS_MEDIA_TOKEN'), request } }
      : {}),
  };
}
export function platformPorts(read: Read, request = fetch) {
  const gateway = platformHttp(
    read('RS_PLATFORM_ORIGIN'),
    read('RS_PLATFORM_TOKEN'),
    {
      encode: (action, input) => ({
        path: action === 'submit' ? '/v1/chat/completions' : '/runs/' + action,
        body: input,
      }),
      receipt(raw) {
        const r = raw as { kind: string; requestId: string; runId: string };
        if (r.kind === 'accepted' && typeof r.runId === 'string')
          return { kind: 'accepted', requestId: r.requestId, runId: r.runId };
        return { kind: 'unknown' };
      },
      stopped(raw, requestId) {
        const r = raw as { requestId?: unknown; runId?: unknown; confirmed?: unknown };
        return {
          runId: typeof r?.runId === 'string' ? r.runId : '',
          confirmed: r?.requestId === requestId && r?.confirmed === true,
        };
      },
    },
    request,
  );
  return c7Platform(gateway, read('RS_C7_ORIGIN'), read('RS_C7_TOKEN'), request);
}
export async function serveWorker(db: Database, org: string, ports: Ports, signal: AbortSignal) {
  while (!signal.aborted) {
    let wait = 250;
    try {
      const cycle = await workerCycle(db, org, ports, 10, signal);
      if (cycle.processed === 10) wait = 0;
    } catch {
      console.error('[sense] worker cycle failed');
      wait = 2000;
    }
    if (!signal.aborted) await sleep(wait, undefined, { signal }).catch(() => {});
  }
}

import { PGlite } from '@electric-sql/pglite';
import { schema, type Database } from './src/db.js';
import { createInbox } from './src/inbox.js';
import { createRouter, type Reference } from './src/consumer.js';
import { publishNext } from './src/outbox.js';
import { plan } from './src/planner.js';
import { workNext, type Ports } from './src/worker.js';
import type { MatrixEvent } from '../gateway/src/http.js';
import { randomUUID } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { sealedData } from './src/secure.js';

export const org = 'simulation',
  room = '!demo:x',
  agent = '@ops:x',
  member = '@human:x';
export const message = (id: string, body: string, extra: Record<string, unknown> = {}): MatrixEvent => ({
  event_id: id,
  room_id: room,
  type: 'm.room.message',
  sender: member,
  content: { msgtype: 'm.text', body, 'm.mentions': { user_ids: [agent] }, ...extra },
});
export async function simulation() {
  const pg = new PGlite();
  await pg.exec(schema);
  const db: Database = { transaction: (work) => pg.transaction((tx) => work(tx)) };
  const config = {
    org,
    registration: 'synthetic',
    rooms: {
      [room]: { level: 'c1' as const, encrypted: false, agents: [agent, '@dev:x'] },
      '!second:x': { level: 'c2' as const, encrypted: false, agents: [agent] },
    },
  };
  const refs: Reference[] = [];
  const visible = new Set<string>();
  const runs = new Map<string, { runId: string; prompt: string; result: string }>();
  const sent = new Map<string, { room: string; agent: string; body: string; event: string }>();
  const media = new Map<string, Buffer>();
  const fault = { submit: false, ack: false, revoked: false, typing: false, version: 1, read: false };
  let result = '已完成验证。';
  let submissions = 0;
  const ports: Ports = {
    cipher: sealedData(randomBytes(32)),
    async authorize(w) {
      return {
        org,
        room: w.room,
        agent: w.agent,
        thread: w.thread,
        requester: w.sender,
        version: fault.version,
        visible,
        agentVisible: visible,
        levels: ['c1', 'c2'],
        modelAllowed: !fault.revoked && w.sender === member,
        audienceAllowed: true,
        encrypted: false,
        typing: fault.typing,
        budgetAvailable: true,
        observing: false,
        allowedActions: ['reply', 'claim', 'file', 'analyze'],
      };
    },
    platform: {
      async submit(requestId, _session, prompt) {
        submissions++;
        const runId = 'run-' + requestId;
        runs.set(requestId, { runId, prompt, result });
        if (fault.submit) {
          fault.submit = false;
          throw Error('lost response');
        }
        return { kind: 'accepted', requestId, runId };
      },
      async lookup(requestId) {
        const r = runs.get(requestId);
        return r ? { kind: 'accepted', requestId, runId: r.runId } : { kind: 'unknown' };
      },
      async read(runId, after) {
        if (fault.read) {
          fault.read = false;
          throw Error('disconnected');
        }
        const run = runs.get(runId.slice(4))!;
        const half = Math.floor(run.result.length / 2);
        return after === runId + '-a'
          ? { runId, after, cursor: runId + '-b', state: 'complete', text: run.result.slice(half) }
          : { runId, after, cursor: runId + '-a', state: 'partial', text: run.result.slice(0, half) };
      },
      async stop(_, runId) {
        return { runId, confirmed: true };
      },
    },
    async send(w, body, txn) {
      if (!sent.has(txn)) sent.set(txn, { room: w.room, agent: w.agent, body, event: '$sent-' + txn });
      if (fault.ack) {
        fault.ack = false;
        throw Error('lost Matrix receipt');
      }
      return sent.get(txn)!.event;
    },
    media: {
      origin: 'https://example.invalid',
      token: 'synthetic',
      async request(input) {
        const data = media.get(String(input).split('/').pop()!);
        return data ? new Response(new Uint8Array(data)) : new Response(null, { status: 404 });
      },
    },
    files: (w) => ({
      allowed: async () => !fault.revoked,
      async upload(file) {
        media.set(file.sha256, file.bytes);
        return { mxc: 'mxc://example.invalid/' + file.sha256 };
      },
      async send(upload, txn) {
        return ports.send(w, upload.mxc, txn);
      },
    }),
  };
  async function receive(events: MatrixEvent[], deferPlanning = false) {
    for (const event of events) visible.add(event.event_id);
    const inbox = createInbox(db, config),
      txn = randomUUID();
    await inbox(txn, events, { events });
    await inbox(txn, events, { events });
    while (
      await publishNext(
        db,
        {
          async publish(subject, data, options) {
            refs.push({ subject, data, msgId: options.msgId });
          },
          async close() {},
        },
        org,
      )
    ) {}
    const router = createRouter(db, config);
    for (const ref of refs.splice(0)) {
      await router(ref);
      await router(ref);
    }
    // Simulate a quiet room without sleeping or changing the first-response deadline.
    await pg.exec("UPDATE sense.room_event SET received_at=now()-interval '16 seconds'");
    return deferPlanning ? [] : plan(db, org, new Date(Date.now() + 1300));
  }
  async function drain() {
    for (let i = 0; i < 100; i++) if (!(await workNext(db, org, ports))) return;
    throw Error('simulation did not converge');
  }
  return {
    pg,
    db,
    config,
    ports,
    visible,
    runs,
    sent,
    media,
    fault,
    receive,
    drain,
    submissions: () => submissions,
    respond: (body: string) => {
      result = body;
    },
  };
}

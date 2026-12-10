import { it, expect } from 'vitest';
import { once } from 'node:events';
import {
  s,
  org,
  room,
  member,
  cfg,
  baseline,
  job,
  ports,
  media,
  ev,
  calls,
  batch,
  queue,
  rows,
  live,
  encryption,
} from './client-fixture.js';
import { workerCycle } from '../src/worker.js';
import { material, Clarification } from '../src/material.js';
import { deliverFile } from '../src/media.js';
import { generateFile } from '../src/evidence.js';
import { adminServer } from '../src/admin.js';
import { platformPorts } from '../src/service.js';
import { nextBatch } from '../src/matrix-client/sync.js';
import { facts, open } from './client-fixture.js';
const approved = () => cfg({ client: { version: 1, members: [member], media: ['file', 'analyze'] } });
const attachment = (id = 'log', size = 50) =>
  ev(
    id,
    {
      msgtype: 'm.file',
      filename: 'ops.log',
      url: 'mxc://x/data',
      info: { size },
      'm.mentions': { user_ids: [] },
    },
    'ops.log',
  );
const question = () => ev('ask', {}, '请分析 ops.log');
it('MC-26 feeds one sync stream, skips baseline, retains no plaintext and freezes on missing keys', async () => {
  const config = cfg({ encrypted: true, level: 'c2' });
  const c = await open(config, undefined, false);
  const cipher = { ...ev('cipher'), type: 'm.room.encrypted', content: { ciphertext: 'test' } };
  live.push(encryption);
  let received = 0,
    decrypted = 0;
  const observer = {
    room,
    device: {
      receive: async () => {
        received++;
      },
      decrypt: async () => {
        if (++decrypted > 1) throw Error('missing keys');
        return { type: 'm.room.message', content: { body: 'private' } };
      },
    },
  };
  queue.push(
    batch([cipher], [...facts(), encryption]),
    batch([{ ...cipher, event_id: '$live' }]),
    batch([{ ...cipher, event_id: '$miss' }]),
  );
  const first = await nextBatch(c.api, config, { rooms: {} }, observer);
  expect(decrypted).toBe(0);
  const second = await nextBatch(c.api, config, first.next, observer);
  expect(second.entries).toEqual([]);
  expect(JSON.stringify(second)).not.toContain('private');
  expect(second.next.rooms[room]?.verified).toBe(1);
  const third = await nextBatch(c.api, config, second.next, observer);
  expect(third.next.rooms[room]?.frozen).toBe('decryption_failed');
  expect(received).toBe(3);
});
it('MC-23 downloads only through the bound device and extracts evidence', async () => {
  const c = await baseline(approved());
  media.reply = async (path, init) => {
    if (!path.includes('/download/')) return;
    expect(path).toBe('v1/media/download/x/data');
    expect(init?.redirect).toBe('error');
    return new Response('ERROR stage12 offline');
  };
  const w = await job(c, [attachment(), question()]);
  const packet = await material(s.db, w, () => c.authorize(w), ports(c).media);
  expect(packet.prompt).toContain('stage12 offline');
  expect(packet.files).toHaveLength(1);
  expect(calls.filter((x) => x.includes('/download/'))).toHaveLength(1);
});
it('MC-23 skips duplicate names and declared oversized files before network IO', async () => {
  const c = await baseline(approved());
  queue.push(batch([attachment('first', 33554433), attachment('second')]));
  await c.poll();
  const w = await job(c, [question()]);
  const read = () => material(s.db, w, () => c.authorize(w), ports(c).media);
  await expect(read()).rejects.toThrow(Clarification);
  await s.pg.exec("UPDATE sense.room_attachment SET withdrawn=true WHERE event_id='$second'");
  await expect(read()).rejects.toThrow('size limit');
  expect(calls.some((x) => x.includes('/download/'))).toBe(false);
});
it('MC-23 discards downloaded data when the audience changes', async () => {
  const c = await baseline(approved()),
    w = await job(c, [attachment(), question()]);
  media.reply = async (path) => {
    if (path.includes('/download/')) {
      live.push(encryption);
      return new Response('ERROR do not send');
    }
  };
  await expect(material(s.db, w, () => c.authorize(w), ports(c).media)).rejects.toThrow();
  expect(s.runs.size).toBe(0);
});
it('MC-24 returns a real m.file envelope through the authorized worker', async () => {
  const c = await baseline(approved());
  const sent: Record<string, unknown>[] = [];
  media.reply = async (path, init) => {
    if (path === 'media/v3/upload') {
      expect(Buffer.from(init!.body as Uint8Array).toString()).toBe('report');
      return Response.json({ content_uri: 'mxc://x/confirmed' });
    }
    if (path.includes('/send/')) sent.push(JSON.parse(String(init?.body)));
  };
  s.respond(JSON.stringify({ type: 'file', filename: 'report.md', content: 'report' }));
  await job(c, [ev('export', {}, '请生成 report.md')]);
  await workerCycle(s.db, org, ports(c));
  expect(sent).toEqual([
    expect.objectContaining({ msgtype: 'm.file', filename: 'report.md', url: 'mxc://x/confirmed' }),
  ]);
  expect(await rows('SELECT state FROM sense.work')).toEqual([{ state: 'sent' }]);
});
it('MC-24 MC-31 reuses an upload and transaction after receipt loss and refuses a later encryption switch', async () => {
  const c = await baseline(approved()),
    w = await job(c);
  const file = generateFile(
    { runId: 'r', complete: true, action: { type: 'file', filename: 'report.md', content: 'x' } },
    { runId: 'r', extension: 'md' },
  );
  const port = ports(c).files!(w);
  let lose = true;
  media.reply = async (path) => {
    if (path === 'media/v3/upload') return Response.json({ content_uri: 'mxc://x/file' });
    if (path.includes('/send/') && lose) {
      lose = false;
      throw Error('lost ack');
    }
  };
  const send = () =>
    deliverFile(s.db, { ...w, requestId: w.request_id, part: 0, encrypted: false }, file, port);
  await expect(send()).rejects.toThrow('lost ack');
  expect(await send()).toMatch(/^\$out/);
  expect(calls.filter((x) => x.endsWith('/upload'))).toHaveLength(1);
  expect(new Set(calls.filter((x) => x.includes('/send/'))).size).toBe(1);
  live.push(encryption);
  await expect(port.upload(file)).rejects.toThrow();
  expect(calls.filter((x) => x.endsWith('/upload'))).toHaveLength(1);
});
it('MC-27 binds platform request, cursor, terminal result and cancellation to the correct run', async () => {
  const p = platformPorts(
    (k) => (k.endsWith('ORIGIN') ? 'https://mock.invalid' : 'fake'),
    async (url, opts) => {
      const u = new URL(String(url));
      expect(opts?.redirect).toBe('error');
      if (u.pathname.endsWith('/snapshot'))
        return Response.json({
          sessionId: 's',
          cursor: 4,
          canonicalSequence: 3,
          state: {},
          resyncRequired: false,
        });
      if (u.pathname.endsWith('/events')) {
        expect(u.searchParams.get('afterCursor')).toBe('4');
        return Response.json({
          events: [
            { type: 'TEXT_MESSAGE_CONTENT', runId: 'wrong', delta: 'hidden' },
            { type: 'TEXT_MESSAGE_CONTENT', runId: 'r', delta: 'ok' },
            { type: 'RUN_FINISHED', runId: 'r', finishReason: 'stop' },
          ],
          cursor: 7,
          hasMore: false,
          resyncRequired: false,
        });
      }
      if (u.pathname.endsWith('/stop'))
        return Response.json({ runId: 'r', requestId: 'req', confirmed: true });
      return Response.json({ kind: 'accepted', requestId: 'req', runId: 'r' });
    },
  );
  expect((await p.submit('wrong', 's', 'text')).kind).toBe('unknown');
  expect((await p.lookup('req')).kind).toBe('accepted');
  const cursor = await p.baseline!('s');
  expect(await p.read('r', cursor, 's')).toMatchObject({ text: 'ok', state: 'complete', cursor: '7' });
  expect((await p.stop!('wrong', 'r')).confirmed).toBe(false);
  expect((await p.stop!('req', 'r')).confirmed).toBe(true);
});
it('MC-28 keeps secrets, device references and message bodies out of the authenticated report', async () => {
  const c = await baseline(approved());
  await job(c);
  const token = 'x'.repeat(30),
    server = adminServer(s.db, approved(), token, [room]);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error();
    const url = 'http://127.0.0.1:' + addr.port + '/admin/client-status';
    expect((await fetch(url)).status).toBe(401);
    const report = (await (await fetch(url, { headers: { Authorization: 'Bearer ' + token } })).json()) as {
      accounts: unknown[];
      rooms: { actions: string[] }[];
    };
    expect(report.accounts[0]).toMatchObject({ status: 'pilot', errors: 0, gaps: 0 });
    expect(report.rooms[0]!.actions).toContain('file');
    expect(JSON.stringify(report)).not.toMatch(/sync_ref|key_ref|token|password|query|device|origin/);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

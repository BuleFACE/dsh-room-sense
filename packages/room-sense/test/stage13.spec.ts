import { expect, it, vi } from 'vitest';
import {
  agent,
  member,
  room,
  org,
  dev,
  s,
  read,
  cfg,
  ev,
  facts,
  membership,
  batch,
  open,
  queue,
  rows,
  live,
  encryption,
  job,
  media,
  calls,
} from './client-fixture.js';
import { MatrixApi, accounts } from '../src/matrix-client/api.js';
import { ClientSession } from '../src/matrix-client/session.js';
import { clientSettings, productionPorts } from '../src/matrix-client/runner.js';
import { material, Clarification } from '../src/material.js';
import { conversationFact } from '../src/topics.js';
import { hash } from '../src/inbox.js';
import { workerCycle } from '../src/worker.js';
import { generateFile } from '../src/evidence.js';
import { deliverFile } from '../src/media.js';
import { createHash } from 'node:crypto';

const sdk = vi.hoisted(() => ({ decrypt: vi.fn(), send: vi.fn(), receive: vi.fn(), close: vi.fn() }));
vi.mock('../src/matrix-client/crypto.js', () => ({
  restoreObserver: async () => ({ room, device: sdk }),
  encryptFile: () => ({ bytes: Buffer.from('cipher'), info: { key: 'sealed-secret' } }),
  decryptFile: () => Buffer.from('ERROR decoded content'),
}));
const policy = {
  members: [member],
  version: 1,
  production: true,
  proactive: true,
  history: true,
  media: ['file', 'analyze'] as ('file' | 'analyze')[],
};
const production = () => cfg({ client: policy });
async function start(encrypted = false) {
  const conf = encrypted
    ? cfg({ level: 'c2', encrypted: true, client: { ...policy, history: false } })
    : production();
  Object.assign(s.config.rooms[room], conf.rooms[room]);
  const base = await open();
  const settings = clientSettings(cfg(), 'observe', read);
  const c = new ClientSession(
    s.db,
    conf,
    base.api,
    settings.vault,
    [room],
    true,
    encrypted ? { room, store: 'fixture', passphraseFile: 'fixture', pins: [] } : undefined,
  );
  await c.open();
  const old = ev('old', {}, 'original quote');
  if (encrypted) live.push(encryption);
  queue.push(batch([old], live));
  await c.poll();
  expect(c.ready).toBe(true);
  const ports = productionPorts([c], [room], settings.cipher, s.ports.platform);
  return { c, ports, old };
}
it('requires individual approval for every production room and routes by account', async () => {
  const conf = production();
  conf.rooms['!second:x'] = { ...conf.rooms[room]!, agents: [dev] };
  const both = (k: string) =>
    k === 'RS_ACCOUNTS'
      ? JSON.stringify([agent, dev].map((a) => ({ agent: a, device: 'R1', tokenFile: 'secret' })))
      : k === 'RS_ACTIVE_ROOMS'
        ? JSON.stringify(Object.keys(conf.rooms))
        : read(k);
  expect(clientSettings(conf, 'production', both).rooms).toEqual([room, '!second:x']);
  conf.rooms['!second:x']!.client = { ...policy, production: false };
  expect(() => clientSettings(conf, 'production', both)).toThrow();
  const { c, ports } = await start();
  const w = await job(c);
  expect(() => ports.authorize({ ...w, agent: dev })).toThrow();
  expect(() => ports.authorize({ ...w, room: '!second:x' })).toThrow();
  await workerCycle(s.db, org, ports);
  expect(await rows('SELECT state FROM sense.work')).toEqual([{ state: 'sent' }]);
});
it('delivers two rooms through their respective accounts without crossing credentials', async () => {
  const second = '!second:x',
    conf = production();
  conf.rooms[second] = { ...conf.rooms[room]!, agents: [dev] };
  Object.assign(s.config.rooms, conf.rooms);
  const settings = clientSettings(cfg(), 'observe', read);
  const sent: string[] = [];
  const clients: ClientSession[] = [];
  for (const [id, user] of [
    [room, agent],
    [second, dev],
  ] as const) {
    const state = [membership(user), ...facts().slice(1)];
    const batches = [
      { next_batch: 'a', rooms: { join: { [id]: { state: { events: state } } } } },
      {
        next_batch: 'b',
        rooms: {
          join: {
            [id]: {
              timeline: { events: [{ ...ev(user, { 'm.mentions': { user_ids: [user] } }), room_id: id }] },
            },
          },
        },
      },
    ];
    const account = { ...JSON.parse(read('RS_ACCOUNTS'))[0], agent: user };
    const api = new MatrixApi(settings.origin, account, new AbortController().signal, async (url) => {
      const path = String(url);
      if (path.endsWith('versions')) return Response.json({ versions: ['v1.11'] });
      if (path.endsWith('/whoami')) return Response.json({ user_id: user, device_id: 'R1' });
      if (path.includes('/sync?')) return Response.json(batches.shift());
      expect(path).toContain('/rooms/' + encodeURIComponent(id) + '/');
      if (path.endsWith('/state')) return Response.json(state);
      if (path.includes('/send/')) {
        sent.push(user);
        return Response.json({ event_id: '$out' + user });
      }
      throw Error('unexpected endpoint');
    });
    const c = new ClientSession(s.db, conf, api, settings.vault, [id], true);
    clients.push(c);
    await c.open();
    await c.poll();
    await c.poll();
  }
  expect(await s.receive([])).toHaveLength(2);
  await workerCycle(s.db, org, productionPorts(clients, [room, second], settings.cipher, s.ports.platform));
  expect(sent.sort()).toEqual([agent, dev].sort());
});
it('permits an approved proactive claim through the same visibility checks', async () => {
  const { c, ports } = await start();
  const w = await job(c, [ev('claim', { 'm.mentions': { user_ids: [] } }, '谁来帮忙')]);
  expect(w.proactive).toBe(true);
  expect((await ports.authorize(w)).allowedActions).toContain('claim');
  await workerCycle(s.db, org, ports);
  expect(await rows('SELECT state FROM sense.work')).toEqual([{ state: 'sent' }]);
});
it('recovers only an exact observed baseline quote and detects changed text', async () => {
  const { c, ports, old } = await start();
  const w = await job(c, [ev('quote', { 'm.relates_to': { 'm.in_reply_to': { event_id: '$old' } } })]);
  media.reply = async (path) => (path.includes('/event/') ? Response.json(old) : undefined);
  const packet = await material(s.db, w, () => ports.authorize(w), undefined, 8000, ports.history);
  expect(packet.prompt).toContain('original quote');
  old.content.body = 'changed';
  expect(await ports.history!(w, '$old')).toBeNull();
});
it('selects a unique file_id and refuses an unknown ID before downloading', async () => {
  const { c, ports } = await start();
  const id = hash(JSON.stringify([org, room, '$file', 0, 1]));
  const file = ev(
    'file',
    { msgtype: 'm.file', url: 'mxc://x/test', filename: 'ops.log', 'm.mentions': { user_ids: [] } },
    'ops.log',
  );
  queue.push(batch([file]));
  await c.poll();
  media.reply = async (path) =>
    path.includes('/download/') ? new Response('ERROR file selected') : undefined;
  const w = await job(c, [ev('ask', {}, '请分析 file_id=' + id.slice(0, 12))]);
  const run = () => material(s.db, w, () => ports.authorize(w), ports.mediaFor!(w));
  expect((await run()).files).toEqual([id]);
  await s.pg.exec(
    "UPDATE sense.room_event SET content=jsonb_set(content,'{body}',to_jsonb('请分析 file_id=deadbeef0000'::text)) WHERE id='$ask'",
  );
  await expect(run()).rejects.toThrow(Clarification);
  expect(calls.filter((p) => p.includes('/download/'))).toHaveLength(1);
});
it('reconciles a lost send receipt from the same device echo before migration', async () => {
  const { c } = await start(),
    w = await job(c);
  media.reply = async (path) => {
    if (path.includes('/send/')) throw Error('network');
    return undefined;
  };
  await expect(c.sendText(w, 'hello', 'receipt')).rejects.toThrow('network');
  queue.push(
    batch([
      {
        ...ev('out'),
        sender: agent,
        content: { msgtype: 'm.text', body: 'hello' },
        unsigned: { transaction_id: 'receipt' },
      },
    ]),
  );
  await c.poll();
  expect(await c.sendText(w, 'hello', 'receipt')).toBe('$out');
  expect(calls.filter((p) => p.includes('/send/'))).toHaveLength(1);
});
it('blocks uncertain device changes and preserves the old binding until whoami passes', async () => {
  const { c } = await start();
  const settings = clientSettings(cfg(), 'observe', read);
  const migrate = async (reported: string) => {
    const api = new MatrixApi(
      c.api.origin,
      { ...c.api.account, device: 'R2', previousDevice: 'R1' },
      new AbortController().signal,
      async (url) =>
        String(url).endsWith('versions')
          ? Response.json({ versions: ['v1.11'] })
          : Response.json({ device_id: reported, user_id: agent }),
    );
    await new ClientSession(s.db, production(), api, settings.vault, [room], true).open();
  };
  await s.pg.query(
    'INSERT INTO sense.client_delivery(org,txn,agent,device,room,digest) VALUES ($1,$2,$3,$4,$5,$6)',
    [org, 'pending', agent, 'R1', room, 'digest'],
  );
  await expect(migrate('R2')).rejects.toThrow('migration');
  await s.pg.exec("UPDATE sense.client_delivery SET event_id='$confirmed'");
  await expect(migrate('R1')).rejects.toThrow();
  expect(await rows('SELECT device FROM sense.client_session')).toEqual([{ device: 'R1' }]);
  await migrate('R2');
  expect(await rows('SELECT device,sync_ref FROM sense.client_session')).toEqual([
    { device: 'R2', sync_ref: null },
  ]);
  expect(await rows('SELECT id FROM sense.client_visibility WHERE scope IS NOT NULL')).toEqual([]);
});
it('binds a generated device once and serializes refresh and vault persistence', async () => {
  const keyFile = JSON.parse(read('RS_ACCOUNTS'))[0].tokenFile;
  let device = '',
    refreshes = 0,
    logins = 0;
  const transport: typeof fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('versions')) return Response.json({ versions: ['v1.11'] });
    if (path.endsWith('/login')) {
      if (init?.method === 'GET') return Response.json({ flows: [{ type: 'm.login.password' }] });
      logins++;
      device = JSON.parse(String(init?.body)).device_id;
      return Response.json({
        device_id: device,
        user_id: agent,
        access_token: 'access',
        refresh_token: 'refresh',
      });
    }
    if (path.endsWith('/refresh')) {
      refreshes++;
      expect(JSON.parse(String(init?.body))).toEqual({ refresh_token: 'refresh' });
      return Response.json({ access_token: 'renewed', refresh_token: 'next' });
    }
    if (path.endsWith('/whoami')) return Response.json({ device_id: device, user_id: agent });
    return new Headers(init?.headers).get('authorization') === 'Bearer renewed'
      ? Response.json({ ok: true })
      : Response.json({}, { status: 401 });
  };
  const connect = async () => {
    const account = accounts(JSON.stringify([{ agent, firstBind: true, passwordFile: keyFile }]), cfg())[0]!;
    const api = new MatrixApi(read('RS_MATRIX_ORIGIN'), account, new AbortController().signal, transport);
    await new ClientSession(s.db, cfg(), api, clientSettings(cfg(), 'observe', read).vault).open();
    expect(account.device).toBe(device);
    return api;
  };
  const api = await connect();
  expect(device).toMatch(/^RS_/);
  await Promise.all([api.call('v3/a'), api.call('v3/b')]);
  expect(await (await connect()).call('v3/c')).toEqual({ ok: true });
  expect([logins, refreshes]).toEqual([1, 1]);
});
it('retries missing keys on a device-only sync and sends encrypted replies and files', async () => {
  const { c, ports } = await start(true);
  const inbound = ev('protected');
  sdk.decrypt
    .mockRejectedValueOnce(Error('missing'))
    .mockResolvedValue({ type: inbound.type, content: inbound.content });
  sdk.send.mockImplementation(async (_room, _txn, _type, _content, authorize) => {
    expect(await authorize()).toContain(member);
    return '$encrypted';
  });
  queue.push(batch([{ ...inbound, type: 'm.room.encrypted', content: { ciphertext: 'secret' } }]));
  await c.poll();
  expect(c.ready).toBe(false);
  expect(await rows('SELECT id FROM sense.room_event')).toEqual([]);
  queue.push({ next_batch: 'device-only' });
  await c.poll();
  expect(c.ready).toBe(true);
  const [id] = await s.receive([]);
  const { loadWork } = await import('../src/planner.js');
  const w = await loadWork(s.db, org, id!);
  expect(await ports.send(w, 'hello', 'txn')).toBe('$encrypted');
  const file = generateFile(
    { runId: 'r', complete: true, action: { type: 'file', filename: 'report.md', content: 'plain' } },
    { runId: 'r', extension: 'md' },
  );
  media.reply = async (path, init) => {
    if (path !== 'media/v3/upload') return;
    expect(Buffer.from(init!.body as Uint8Array).toString()).toBe('cipher');
    return Response.json({ content_uri: 'mxc://x/upload' });
  };
  await deliverFile(s.db, { ...w, encrypted: true, requestId: w.request_id, part: 0 }, file, ports.files!(w));
  expect(sdk.send.mock.calls.at(-1)![3].file.key).toBe('sealed-secret');
  expect(calls.some((p) => p.includes('/send/m.room.message'))).toBe(false);
});
it('seals inbound file descriptors and verifies ciphertext before analysis', async () => {
  const { c, ports } = await start(true);
  const digest = createHash('sha256').update('cipher').digest('base64');
  const file = ev(
    'attachment',
    {
      msgtype: 'm.file',
      file: { v: 'v2', url: 'mxc://x/data', key: 'secret-key', hashes: { sha256: digest } },
      'm.mentions': { user_ids: [] },
    },
    'ops.log',
  );
  const ask = ev('analyze', {}, '请分析 ops.log');
  sdk.decrypt.mockImplementation(async (_room, e) => ({
    type: 'm.room.message',
    content: e.event_id === file.event_id ? file.content : ask.content,
  }));
  const w = await job(
    c,
    [file, ask].map((e) => ({ ...e, type: 'm.room.encrypted', content: { ciphertext: 'cipher' } })),
  );
  expect(JSON.stringify(await rows('SELECT content FROM sense.room_event'))).not.toContain('secret-key');
  media.reply = async (path) => (path.includes('/download/') ? new Response('cipher') : undefined);
  const packet = await material(s.db, w, () => ports.authorize(w), ports.mediaFor!(w));
  expect(packet.prompt).toContain('decoded content');
});
it('extracts named decisions and owners while ignoring tentative wording', () => {
  expect(conversationFact('关于上线，大家一致同意周五发布')).toContain('【上线】决定');
  expect(conversationFact('部署，由小明负责检查日志')).toContain('【部署】待办');
  expect(conversationFact('上线，我们可能周五发布？')).not.toContain('决定');
});

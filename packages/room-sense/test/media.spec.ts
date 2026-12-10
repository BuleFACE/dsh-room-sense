import { PGlite } from '@electric-sql/pglite';
import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import { type Database, schema } from '../src/db.js';
import { createInbox, hash } from '../src/inbox.js';
import { interact, syncDevice, shardFor } from '../src/device.js';
import { generateFile } from '../src/evidence.js';
import { downloadFiles, deliverFile } from '../src/media.js';
const engine = new PGlite();
const db: Database = { transaction: (work) => engine.transaction((tx) => work(tx)) };
const room = '!secure:x',
  org = 'org',
  agent = '@bot:x',
  d = { agent, device: 'A' };
const cfg = {
  org,
  registration: 'as',
  rooms: { [room]: { level: 'c3' as const, encrypted: true, agents: [agent] } },
};
beforeAll(async () => {
  await engine.exec(schema);
}, 30000);
afterAll(() => engine.close());
it('requires trusted device plaintext and resumes from a saved opaque reference', async () => {
  const events = [
    {
      event_id: '$m',
      room_id: room,
      sender: '@human:x',
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'test' },
    },
  ];
  await createInbox(db, cfg)('plain', events, { events });
  expect((await engine.query('SELECT * FROM sense.attention_log')).rows).toHaveLength(0);
  const login = vi.fn(async () =>
    Response.json({ device_id: d.device, user_id: agent, access_token: 'secret' }),
  );
  const credentials = { origin: 'https://test.invalid', asToken: 'as' };
  const sync = vi
    .fn()
    .mockResolvedValueOnce({ trusted: false, nextRef: 'x', events })
    .mockResolvedValueOnce({ trusted: true, nextRef: 'checkpoint-1', events })
    .mockResolvedValueOnce({ trusted: true, nextRef: 'checkpoint-2', events: [] });
  const store = { saveToken: async () => 'vault-id', sync };
  await expect(syncDevice(db, cfg, d, store, credentials, login)).rejects.toThrow('checkpoint');
  await syncDevice(db, cfg, d, store, credentials, login);
  await syncDevice(db, cfg, d, store, credentials, login);
  expect(login).toHaveBeenCalledTimes(1);
  expect(sync.mock.calls[2]?.[2]).toBe('checkpoint-1');
  const rows = (await engine.query('SELECT * FROM sense.device_identity')).rows;
  expect(rows[0]).toMatchObject({ shard: shardFor(org, d), sync_ref: 'checkpoint-2', version: 2 });
  expect(JSON.stringify(rows)).not.toContain('secret');
  expect((await engine.query('SELECT * FROM sense.attention_log')).rows).toHaveLength(1);
});
it('A-22b never falls back to AS reactions in encrypted rooms', async () => {
  const ports = { allowed: async () => true, as: vi.fn(), audit: vi.fn() };
  const action = { kind: 'reaction' as const, event: '$m', txn: 't', emoji: '👍' };
  await expect(interact(cfg, room, agent, action, ports)).rejects.toThrow('device');
  expect(ports.as).not.toHaveBeenCalled();
  expect(ports.audit).toHaveBeenCalledWith('device_required');
  await interact(cfg, room, agent, { kind: 'typing', on: true }, ports);
  expect(ports.as).toHaveBeenCalledTimes(1);
});
it('A-42 restricts downloads to Matrix, rejects bad ciphertext before decryption and rechecks access', async () => {
  const file = {
    org,
    room,
    thread: null,
    id: 'f',
    event: 'e',
    revision: 1,
    name: 'log',
    level: 'c3',
    expires: Date.now() + 120000,
    withdrawn: false,
    mxc: 'mxc://example.org/abc',
    encryption: { keyRef: 'vault', cipherSha256: hash('cipher') },
  };
  const acl = {
    org,
    room,
    thread: null,
    agent,
    requester: 'user',
    version: 1,
    levels: ['c3'],
    visible: new Set(['e']),
    agentVisible: new Set(['e']),
    modelAllowed: true,
    audienceAllowed: true,
  };
  const resolve = async () => ({ files: [file], acl, encrypted: true });
  const decrypt = vi.fn(async () => Buffer.from('clear'));
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response('bad'))
    .mockImplementation(async () => new Response('cipher'));
  const transport = { origin: 'https://test.invalid', token: 'test', request, decrypt };
  await expect(downloadFiles(['f'], resolve, transport)).rejects.toThrow('cipher');
  expect(decrypt).not.toHaveBeenCalled();
  expect((await downloadFiles(['f'], resolve, transport))[0]?.toString()).toBe('clear');
  file.mxc = 'https://other.invalid/';
  await expect(downloadFiles(['f'], resolve, transport)).rejects.toThrow('reference');
  expect(request).toHaveBeenCalledTimes(2);
});
it('A-44 persists uploaded MXC, reuses transaction on lost ack and never falls back to plaintext', async () => {
  const file = generateFile(
    { runId: 'r', complete: true, action: { type: 'file', filename: 'a.md', content: 'ok' } },
    { runId: 'r', extension: 'md' },
  );
  const target = { org, room, thread: null, agent, encrypted: true, requestId: 'r', part: 0 };
  const ports = { allowed: vi.fn().mockResolvedValue(true), upload: vi.fn(), send: vi.fn() };
  await expect(deliverFile(db, target, file, ports)).rejects.toThrow('device');
  const device = {
    encryptUpload: vi.fn().mockResolvedValue({ mxc: 'mxc://example.org/abc', keyRef: 'vault' }),
    sendEncrypted: vi.fn().mockRejectedValueOnce(Error('lost')).mockResolvedValue('$sent'),
  };
  const deliver = () => deliverFile(db, target, file, { ...ports, device });
  ports.allowed.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(deliver()).rejects.toThrow('revoked');
  expect(device.sendEncrypted).not.toHaveBeenCalled();
  await expect(deliver()).rejects.toThrow('lost');
  expect(await deliver()).toBe('$sent');
  expect(await deliver()).toBe('$sent');
  expect(device.encryptUpload).toHaveBeenCalledTimes(1);
  expect(device.sendEncrypted).toHaveBeenCalledTimes(2);
  expect(device.sendEncrypted.mock.calls[0]).toEqual(device.sendEncrypted.mock.calls[1]);
  expect(ports.send).not.toHaveBeenCalled();
});

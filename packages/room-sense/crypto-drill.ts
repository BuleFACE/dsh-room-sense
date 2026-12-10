import { enroll, TrustedDevice, encryptFile, decryptFile, type Pin } from './src/matrix-client/crypto.js';
import { startStaggered } from './src/matrix-client/runner.js';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { type Json, object } from './src/matrix-client/api.js';
import { setTimeout as wait } from 'node:timers/promises';

// Local Homeserver fixture. Only public keys, signed one-time keys and encrypted envelopes cross devices.
async function run(root: string) {
  const pass = randomBytes(32).toString('hex'),
    room = '!demo:x',
    org = 'offline';
  const alice = { agent: '@alice:x', device: 'ALICE' },
    bob = { agent: '@bob:x', device: 'BOB' };
  const capacity = process.argv[3] === 'capacity';
  const group = capacity
    ? Array.from({ length: 24 }, (_, i) => ({ agent: '@user' + i + ':x', device: 'D' + i }))
    : [alice, bob];
  const users = group.map((d) => d.agent);
  const pins: Pin[] = [];
  for (const d of group) pins.push(await enroll(root, org, d, pass));
  await assert.rejects(enroll(root, org, group[0]!, pass));
  const keys: Record<string, Json> = {},
    one: Record<string, Json> = {},
    inbox: Record<string, Json[]> = {};
  const deliveries = new Map<string, Json>();
  const server = (account: typeof alice) => ({
    account,
    async call(path: string, _method?: string, payload?: unknown): Promise<Json> {
      const body = object(payload),
        id = account.agent;
      if (path.startsWith('v3/rooms/' + encodeURIComponent(room) + '/send/m.room.encrypted/')) {
        assert.equal(_method, 'PUT');
        assert.equal(body.algorithm, 'm.megolm.v1.aes-sha2');
        assert.ok(!body.body && !body.file && !body.url && !body.key);
        const event_id = '$test' + path.split('/').at(-1);
        deliveries.set(event_id, body);
        return { event_id };
      }
      if (path === 'v3/keys/upload') {
        if (body.device_keys) keys[id] = { [account.device]: body.device_keys };
        one[id] = { ...one[id], ...object(body.one_time_keys ?? {}) };
        return { one_time_key_counts: { signed_curve25519: Object.keys(one[id]!).length } };
      }
      if (path === 'v3/keys/query') {
        const device_keys: Json = {};
        for (const user of Object.keys(object(body.device_keys))) device_keys[user] = keys[user] ?? {};
        return { device_keys, failures: {} };
      }
      if (path === 'v3/keys/claim') {
        const one_time_keys: Json = {};
        for (const [user, ds] of Object.entries(object(body.one_time_keys))) {
          const devices: Json = {};
          for (const device of Object.keys(object(ds))) {
            const key = Object.keys(one[user]!)[0]!;
            devices[device] = { [key]: one[user]![key] };
            delete one[user]![key];
          }
          one_time_keys[user] = devices;
        }
        return { one_time_keys, failures: {} };
      }
      if (path.startsWith('v3/sendToDevice/')) {
        for (const [user, ds] of Object.entries(object(body.messages)))
          for (const content of Object.values(object(ds))) {
            assert.equal(object(content).algorithm, 'm.olm.v1.curve25519-aes-sha2');
            (inbox[user] ??= []).push({ type: 'm.room.encrypted', sender: id, content });
          }
        return {};
      }
      throw Error('unexpected endpoint');
    },
  });
  if (capacity) {
    const devices: TrustedDevice[] = [];
    try {
      for (const d of group) devices.push(await TrustedDevice.restore(root, org, server(d), pass, pins));
      await Promise.all(devices.map((d) => d.receive({})));
      const agents = devices.slice(0, 4);
      const receive = async (index: number) => {
        await devices[index]!.receive({ to_device: { events: inbox[users[index]!]?.splice(0) ?? [] } });
      };
      let handshakes = 0;
      await startStaggered(
        devices.slice(0, 10),
        async (d) => {
          const i = devices.indexOf(d);
          const content = await d.encrypt(room, users, 'm.room.message', { body: 'hello' });
          const target = (i + 1) % 10;
          await receive(target);
          await devices[target]!.decrypt(room, {
            type: 'm.room.encrypted',
            sender: users[i],
            room_id: room,
            event_id: '$hello' + i,
            origin_server_ts: Date.now(),
            content,
          });
          handshakes++;
        },
        new AbortController().signal,
      );
      assert.equal(handshakes, 10);
      console.log('A-19', { handshakes });
      let decoded = 0,
        micros = 0,
        peakCpuPercent = 0;
      let lastSample = performance.now(),
        lastCpu = process.cpuUsage();
      const start = performance.now(),
        cpu = process.cpuUsage();
      for (let r = 0; r < 10; r++) {
        const id = '!capacity' + r + ':x';
        for (let page = 0; page < 10; page++) {
          const timeline = await Promise.all(
            devices.slice(4).map(async (sender, i) => {
              const body = 'message-' + r + '-' + (page * 20 + i);
              const content = await sender.encrypt(id, users, 'm.room.message', { msgtype: 'm.text', body });
              return {
                body,
                envelope: {
                  type: 'm.room.encrypted',
                  sender: users[i + 4],
                  room_id: id,
                  event_id: '$' + body,
                  origin_server_ts: Date.now(),
                  content,
                },
              };
            }),
          );
          await Promise.all(
            agents.map(async (device, i) => {
              await receive(i);
              for (const { body, envelope } of timeline) {
                const at = performance.now();
                const clear = await device.decrypt(id, envelope);
                micros += (performance.now() - at) * 1000;
                assert.equal(clear.content.body, body);
                decoded++;
              }
            }),
          );
          for (const user of users.slice(4)) delete inbox[user];
          const delta = process.cpuUsage(lastCpu);
          const now = performance.now();
          peakCpuPercent = Math.max(peakCpuPercent, (delta.user + delta.system) / (10 * (now - lastSample)));
          lastCpu = process.cpuUsage();
          lastSample = now;
        }
        console.log('A-17', { rooms: r + 1, decoded });
      }
      assert.equal(decoded, 8000);
      console.log(
        JSON.stringify({
          decoded,
          handshakes,
          peakCpuPercent,
          meanDecryptUs: micros / decoded,
          cpu: process.cpuUsage(cpu),
          elapsedMs: performance.now() - start,
        }),
      );
    } finally {
      global.gc?.();
      await wait(500);
      for (const d of devices) d.close();
    }
    return;
  }
  await assert.rejects(
    TrustedDevice.restore(root, org, server(alice), pass, [{ ...pins[0]!, ed25519: 'x'.repeat(43) }]),
  );
  await assert.rejects(TrustedDevice.restore(root, org, server({ ...alice, device: 'LOST' }), pass, pins));
  const a = await TrustedDevice.restore(root, org, server(alice), pass, pins);
  const b = await TrustedDevice.restore(root, org, server(bob), pass, pins);
  try {
    await a.receive({});
    await b.receive({});
    let seq = 0;
    async function round(
      from: TrustedDevice,
      to: TrustedDevice,
      sender: string,
      target: string,
      type: 'm.room.message' | 'm.reaction',
      content: Json,
    ) {
      const event_id = await from.send(room, String(++seq), type, content, async () => users);
      const envelope = {
        event_id,
        type: 'm.room.encrypted',
        sender,
        room_id: room,
        origin_server_ts: Date.now(),
        content: deliveries.get(event_id),
      };
      if (seq === 1) await assert.rejects(to.decrypt(room, envelope));
      await to.receive({ to_device: { events: inbox[target]?.splice(0) ?? [] } });
      const result = await to.decrypt(room, envelope);
      assert.equal(result.type, type);
      for (const [k, v] of Object.entries(content)) assert.deepEqual(result.content[k], v);
      await assert.rejects(to.decrypt('!other:x', envelope));
      return result.content;
    }
    await assert.rejects(a.encrypt(room, [alice.agent], 'm.room.message', { body: 'deny' }));
    await round(a, b, alice.agent, bob.agent, 'm.room.message', { msgtype: 'm.text', body: 'test message' });
    await round(b, a, bob.agent, alice.agent, 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', event_id: '$test1', key: '👍' },
    });
    const plain = Buffer.from('test attachment'),
      file = encryptFile(plain);
    const received = await round(a, b, alice.agent, bob.agent, 'm.room.message', {
      msgtype: 'm.file',
      body: 'test.txt',
      file: { ...file.info, url: 'mxc://x/file' },
    });
    assert.deepEqual(decryptFile(file.bytes, object(received.file)), plain);
    let checks = 0;
    await assert.rejects(
      a.send(room, 'revoked', 'm.room.message', { msgtype: 'm.text', body: 'denied' }, async () =>
        ++checks === 1 ? users : [alice.agent],
      ),
      /audience changed/,
    );
    assert.equal(deliveries.size, 3);
    file.bytes[0] = file.bytes[0]! ^ 1;
    assert.throws(() => decryptFile(file.bytes, file.info));
    console.log('SDK_ROUNDTRIP_OK');
  } finally {
    // Native Device objects can retain a SQLite pool. Finalize them while Tokio is still alive.
    global.gc?.();
    await wait(500);
    a.close();
    b.close();
  }
}
const { mkdtemp, rm } = await import('node:fs/promises');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const automatic = process.argv[2] === 'auto';
const root = automatic ? await mkdtemp(join(tmpdir(), 'rs-capacity-')) : process.argv[2]!;
try {
  await run(root);
} finally {
  await wait(100);
  if (automatic) await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

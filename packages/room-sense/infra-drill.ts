import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import pg from 'pg';
import { connect } from 'nats';
import { provision, serverConfig, planBus } from './src/infra.js';
import { schema } from './src/db.js';
import { parseConfig } from './src/config.js';
import { createNatsPublisher } from '../gateway/src/nats.js';
const pgBin = process.env.RS_TEST_PG_BIN!,
  natsBin = process.env.RS_TEST_NATS_BIN!;
if (!pgBin || !natsBin) throw Error('set RS_TEST_PG_BIN and RS_TEST_NATS_BIN');
const exe = (name: string) => join(pgBin, name + (process.platform === 'win32' ? '.exe' : ''));
async function port() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error();
  server.close();
  await once(server, 'close');
  return addr.port;
}
const root = await mkdtemp(join(tmpdir(), 'sense-infra-')),
  data = join(root, 'pg'),
  pw = join(root, 'pw'),
  file = join(root, 'nats.conf');
const secret = () => randomBytes(32).toString('hex');
const pass = secret(),
  admin = secret(),
  runtime = secret(),
  appPassword = secret(),
  durable = 'RS_CLIENT';
const cfg = parseConfig(
  JSON.stringify({
    org: 'test',
    rooms: { '!demo:x': { level: 'c1', encrypted: false, agents: ['@ops:x'] } },
  }),
  'client',
);
const pgPort = await port(),
  busPort = await port(),
  servers = 'nats://127.0.0.1:' + busPort;
const args = { host: '127.0.0.1', port: pgPort, database: 'postgres', user: 'postgres', password: pass };
let started = false,
  server: ReturnType<typeof spawn> | undefined;
try {
  await writeFile(pw, pass, { mode: 0o600 });
  execFileSync(
    exe('initdb'),
    ['-D', data, '-U', 'postgres', '--auth=scram-sha-256', '--pwfile=' + pw, '--locale=C', '-E', 'UTF8'],
    { windowsHide: true, timeout: 45000 },
  );
  execFileSync(
    exe('pg_ctl'),
    ['-D', data, '-l', join(root, 'pg.log'), '-o', '-p ' + pgPort + ' -h 127.0.0.1', '-w', 'start'],
    { windowsHide: true, timeout: 60000, stdio: 'ignore' },
  );
  started = true;
  const db = new pg.Client(args);
  await db.connect();
  try {
    await db.query("CREATE ROLE roomsense LOGIN PASSWORD '" + appPassword + "'");
    await db.query('CREATE DATABASE roomsense OWNER roomsense');
  } finally {
    await db.end();
  }
  const app = new pg.Client({ ...args, database: 'roomsense', user: 'roomsense', password: appPassword });
  await app.connect();
  try {
    await app.query(schema);
    await app.query(schema);
    assert.equal((await app.query('SELECT max(version) AS v FROM sense.schema_revision')).rows[0].v, 7);
    await assert.rejects(app.query('SELECT * FROM pg_authid'));
    console.log('PG_EMPTY_REPLAY_AND_ROLE_OK');
  } finally {
    await app.end();
  }
  const spec = serverConfig(cfg, durable, admin, runtime);
  await writeFile(
    file,
    JSON.stringify({
      ...spec,
      host: '127.0.0.1',
      port: busPort,
      jetstream: { store_dir: join(root, 'js').replaceAll('\\', '/') },
    }),
    { mode: 0o600 },
  );
  server = spawn(natsBin, ['-c', file], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  await wait(900);
  const nc = await connect({ servers, user: 'bootstrap', pass: admin, reconnect: false });
  try {
    await provision(nc, cfg, durable);
    await provision(nc, cfg, durable);
    const pub = await createNatsPublisher(servers, {
      credentials: { user: 'roomsense', pass: runtime },
      timeoutMs: 1800,
    });
    try {
      const subject = planBus(cfg, durable).filters[0]!;
      const consumer = await pub.connection.jetstream().consumers.get('ORG_EVENTS', durable);
      for (let i = 0; i < 2; i++)
        await pub.publish(subject, Buffer.from('test'), { msgId: 'synthetic', ttlSeconds: 60 });
      const m = await consumer.next({ expires: 2000 });
      assert.equal(m?.subject, subject);
      assert.ok(await m!.ackAck());
      assert.equal((await consumer.info()).num_pending, 0);
      await assert.rejects(
        pub.publish('dsh.org.outside.room.unknown.c1.event', Buffer.from('test'), {
          msgId: 'denied',
          ttlSeconds: 60,
        }),
      );
      console.log('NATS_TTL_DEDUP_ACK_AND_DENY_OK');
    } finally {
      await pub.connection.close();
    }
  } finally {
    await nc.close();
  }
} finally {
  if (server && server.exitCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  if (started)
    execFileSync(exe('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'], {
      windowsHide: true,
      timeout: 30000,
    });
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

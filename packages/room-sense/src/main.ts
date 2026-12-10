import pg from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { intakeServer } from './intake.js';
import { createNatsPublisher } from '../../gateway/src/nats.js';
import { matrixMode, parseConfig, readSetting } from './config.js';
import { clientSettings, clientRuntime, claimAccounts } from './matrix-client/runner.js';
import { postgres, schema } from './db.js';
import { createInbox } from './inbox.js';
import { publishNext, replayDead } from './outbox.js';
import { adminServer } from './admin.js';
import { Runtime } from './runtime.js';
import { expire } from './secure.js';
import { mode, livePorts, serveWorker } from './service.js';
import { consumeEvents, subjects, createRouter } from './consumer.js';

async function start() {
  const role = mode(process.argv[2] === 'simulate' ? 'simulate' : process.env.RS_MODE);
  if (role === 'simulate') {
    await import('../scenario.js');
    return;
  }
  const modeId = matrixMode(process.env.RS_MATRIX_MODE);
  const config = parseConfig(readSetting('RS_CONFIG'), modeId);
  const durable = process.env.RS_CONSUMER;
  if (durable && !/^[A-Za-z0-9_-]+$/.test(durable)) throw Error('invalid consumer name');
  if (process.argv[2] === 'subjects') {
    console.log(JSON.stringify([...subjects(config).keys()].sort()));
    return;
  }
  const settings = modeId === 'client' ? clientSettings(config, role) : undefined;
  const hsToken = settings ? undefined : readSetting('RS_HS_TOKEN');
  const natsUrl = readSetting('RS_NATS_URL');
  const credentials = process.env.RS_NATS_USER
    ? { user: readSetting('RS_NATS_USER'), pass: readSetting('RS_NATS_PASSWORD') }
    : undefined;
  const port = Number(process.env.RS_PORT ?? 8090);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid port');
  const pool = new pg.Pool({
    connectionString: readSetting('RS_DATABASE_URL'),
    connectionTimeoutMillis: 3000,
  });
  pool.on('error', () => console.error('[sense] database connection lost'));
  const db = postgres(pool);
  const abort = new AbortController();
  const client = settings ? clientRuntime(db, config, settings, abort.signal) : undefined;
  const ports =
    role === 'observe' || process.argv[2]
      ? undefined
      : client
        ? client.ports
        : livePorts(db, config, role, readSetting);
  if (ports && !durable) throw Error('active mode requires RS_CONSUMER');
  await pool.query(schema);
  if (process.argv[2] === 'recover') {
    try {
      const route = createRouter(db, config);
      const rows = await pool.query(
        `SELECT o.subject,o.payload,o.msg_id FROM sense.event_outbox o
        LEFT JOIN sense.consume_receipt r USING(msg_id)
        WHERE o.payload->>'org'=$1 AND o.published_at IS NOT NULL AND r.msg_id IS NULL AND o.msg_id=$2`,
        [config.org, process.argv[3] ?? ''],
      );
      const ref = rows.rows[0];
      console.log(
        'Recovery:',
        ref
          ? await route({
              subject: ref.subject,
              data: Buffer.from(JSON.stringify(ref.payload)),
              msgId: ref.msg_id,
            })
          : 'not pending',
      );
    } finally {
      await pool.end();
    }
    return;
  }
  if (process.argv[2] === 'replay') {
    const result = await replayDead(db, process.argv[3] ?? '', config.org);
    console.log('Requeued:', result.rows.length);
    await pool.end();
    return;
  }
  const server =
    client?.server ??
    intakeServer(port, hsToken!, createInbox(db, config), () =>
      pool.query('SELECT 1 FROM sense.matrix_transaction LIMIT 1'),
    );
  const admin =
    process.env.RS_ADMIN_TOKEN_FILE || process.env.RS_ADMIN_TOKEN
      ? adminServer(db, config, readSetting('RS_ADMIN_TOKEN'), ports?.rooms ?? [])
      : undefined;
  const adminPort = Number(process.env.RS_ADMIN_PORT ?? 8091);
  if (admin && (!Number.isInteger(adminPort) || adminPort < 1 || adminPort > 65535 || adminPort === port))
    throw Error('invalid admin port');
  // Observation mode never submits. A stalled run can still be locally blocked after restart.
  const watchdog = new Runtime(db, {
    async submit() {
      throw Error('observation only');
    },
    async lookup() {
      return { kind: 'unknown' };
    },
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = true;
  // Keep ownership on a dedicated connection. A lost connection also stops the pull loop.
  const ownership = durable || settings ? await pool.connect() : undefined;
  let consuming: Promise<void> | undefined;
  const stop = () => {
    running = false;
    abort.abort();
    clearInterval(timer);
    admin?.close();
    server.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (ownership) {
    ownership.on('error', stop);
    for (const room of Object.keys(config.rooms).sort()) {
      const result = await ownership
        .query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [
          JSON.stringify(['sense-room', config.org, room]),
        ])
        .catch(() => null);
      if (!result?.rows[0]?.acquired) {
        ownership.release(true);
        await pool.end();
        throw Error('room already owned');
      }
    }
    if (settings) {
      try {
        await claimAccounts(ownership, config, settings);
      } catch (e) {
        ownership.release(true);
        await pool.end();
        throw e;
      }
    }
    const lock = await ownership
      .query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [
        JSON.stringify(['room-sense', config.org, config.registration]),
      ])
      .catch(() => null);
    if (!lock?.rows[0]?.acquired) {
      clearInterval(timer);
      ownership.release(true);
      await pool.end();
      throw Error('consumer already running');
    }
  }
  if (!ports)
    timer = setInterval(
      () =>
        void watchdog
          .sweep(config.org)
          .then(() => expire(db, config.org))
          .catch(() => console.error('[sense] maintenance unavailable')),
      10000,
    );
  admin?.on('error', () => {
    process.exitCode = 1;
    stop();
  });
  admin?.listen(adminPort, '127.0.0.1', () => console.log('[sense] local admin', adminPort));
  server.on('error', () => {
    process.exitCode = 1;
    stop();
  });
  server.listen(port, process.env.RS_HOST ?? '127.0.0.1', () => console.log('[sense]', role, port));
  const worker = ports ? serveWorker(db, config.org, ports, abort.signal) : undefined;
  const syncing = client?.run();
  let publisher: Awaited<ReturnType<typeof createNatsPublisher>> | undefined;
  while (running) {
    try {
      if (!publisher || publisher.connection.isClosed()) {
        await consuming;
        publisher = await createNatsPublisher(natsUrl, {
          name: 'room-sense',
          ...(credentials ? { credentials } : {}),
        });
        if (durable) consuming = consumeEvents(publisher.connection, db, config, durable, abort.signal);
      }
      if (!(await publishNext(db, publisher, config.org))) await sleep(250);
    } catch {
      console.error('[sense] outbox unavailable');
      await sleep(2000);
    }
  }
  await consuming;
  await worker;
  await syncing;
  await publisher?.close();
  ownership?.release(true);
  await pool.end();
}
start().catch((e) => {
  console.error(
    '[sense] startup failed',
    e instanceof Error && e.message.startsWith('Missing RS_')
      ? e.message
      : 'check configuration and database',
  );
  process.exitCode = 1;
});

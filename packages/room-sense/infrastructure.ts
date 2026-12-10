import { parseConfig, readSetting } from './src/config.js';
import { provision, serverConfig } from './src/infra.js';
import { writeFile, mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { connect } from 'nats';
import { schema } from './src/db.js';
import pg from 'pg';
async function run() {
  const cfg = parseConfig(readSetting('RS_CONFIG'), 'client'),
    durable = process.env.RS_CONSUMER ?? 'RS_CLIENT';
  if (process.argv[2] === 'prepare') {
    const root = readSetting('RS_SECRETS_DIR');
    await mkdir(root, { mode: 0o700 });
    for (const sub of ['client', 'bootstrap']) await mkdir(join(root, sub), { mode: 0o700 });
    const save = (name: string, body: string) =>
      writeFile(join(root, name), body, { mode: 0o600, flag: 'wx' });
    const secret = () => randomBytes(32).toString('hex');
    const pass = secret(),
      runtime = secret(),
      database = secret();
    await save('bootstrap/pg_root', secret());
    await save(
      'bootstrap/init.sql',
      "CREATE ROLE roomsense LOGIN PASSWORD '" + database + "'; ALTER DATABASE roomsense OWNER TO roomsense;",
    );
    await save('bootstrap/nats_bootstrap', pass);
    await save('bootstrap/nats.conf', JSON.stringify(serverConfig(cfg, durable, pass, runtime)));
    await save('client/database_url', 'postgresql://roomsense:' + database + '@db:5432/roomsense');
    await save('client/nats_password', runtime);
    await save('client/keyring.json', JSON.stringify({ active: 'k1', keys: { k1: secret() } }));
    await save('client/rooms.json', JSON.stringify(cfg));
    return;
  }
  const pass = readSetting('RS_NATS_BOOTSTRAP');
  if (process.argv[2] === 'render') {
    const spec = serverConfig(cfg, durable, pass, readSetting('RS_NATS_PASSWORD'));
    await writeFile(readSetting('RS_NATS_CONF'), JSON.stringify(spec, null, 2), { mode: 0o600, flag: 'wx' });
    return;
  }
  if (process.argv[2] !== 'init') throw Error();
  const db = new pg.Client({
    connectionString: readSetting('RS_DATABASE_URL'),
    connectionTimeoutMillis: 5000,
  });
  await db.connect();
  try {
    const role = await db.query('SELECT rolsuper FROM pg_roles WHERE rolname=current_user');
    if (role.rows[0]?.rolsuper !== false) throw Error();
    await db.query(schema);
  } finally {
    await db.end();
  }
  const nc = await connect({
    servers: readSetting('RS_NATS_URL'),
    user: 'bootstrap',
    pass,
    reconnect: false,
  });
  try {
    console.log('RoomSense initialized', await provision(nc, cfg, durable), 'subjects');
  } finally {
    await nc.close();
  }
}
run().catch(() => {
  console.error(
    'Check isolated database role, NATS credentials, TTL, subject and durable policy. Existing conflicting resources are never replaced.',
  );
  process.exitCode = 1;
});

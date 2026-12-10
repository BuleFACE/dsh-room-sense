import pg from 'pg';
import { readFile, writeFile } from 'node:fs/promises';
import {
  backupKeys,
  restoreKeys,
  keyring,
  nextKey,
  rotateStaging,
  maintainSnapshot,
  type KeySet,
} from './src/keys.js';
import { postgres } from './src/db.js';
import { matrixMode, parseConfig, readSetting } from './src/config.js';
import { retain } from './src/retention.js';
async function run() {
  const [op, target, flag] = process.argv.slice(2);
  const { org } = parseConfig(readSetting('RS_CONFIG'), matrixMode(process.env.RS_MATRIX_MODE));
  const save = (value: string) => {
    if (!target) throw Error('missing output');
    return writeFile(target, value, { flag: 'wx', flush: true, mode: 0o600 });
  };
  const keys = (): KeySet => JSON.parse(readSetting('RS_KEYRING'));
  const wrap = () => Buffer.from(readSetting('RS_WRAPPING_KEY'), 'hex');
  if (op === 'backup') return save(backupKeys(keys(), org, wrap()));
  if (op === 'restore') return save(JSON.stringify(restoreKeys(readSetting('RS_KEY_BACKUP'), org, wrap())));
  if (op === 'next') return save(JSON.stringify(nextKey(keys(), readSetting('RS_NEW_KEY_ID'))));
  if (!['retention', 'rotate', 'snapshots'].includes(op ?? '')) throw Error('invalid command');
  const pool = new pg.Pool({
    connectionString: readSetting('RS_DATABASE_URL'),
    connectionTimeoutMillis: 3000,
  });
  const db = postgres(pool);
  try {
    if (op === 'retention') {
      const apply = target === '--apply';
      console.log({ apply, counts: await retain(db, org, JSON.parse(readSetting('RS_RETENTION')), apply) });
    } else if (op === 'rotate') {
      const config = keys();
      keyring(config);
      console.log({ rotated: await rotateStaging(db, org, config) });
    } else {
      if (!target) throw Error('missing manifest');
      const manifest = JSON.parse(await readFile(target, 'utf8'));
      if (!Array.isArray(manifest)) throw Error('invalid manifest');
      const config = keys(),
        root = readSetting('RS_VAULT_DIR');
      for (const item of manifest) {
        if (!['token', 'file', 'sync'].includes(item.kind)) throw Error('invalid kind');
        console.log(
          await maintainSnapshot(
            db,
            root,
            org,
            item,
            item.kind,
            item.ref,
            config,
            flag === '--retire' ? Number(readSetting('RS_SNAPSHOT_DAYS')) : undefined,
          ),
        );
      }
    }
  } finally {
    await pool.end();
  }
}
run().catch(() => {
  console.error('维护未完成，请检查命令、密钥版本、配置和目标文件。');
  process.exitCode = 1;
});

import { readSetting, parseConfig } from './src/config.js';
import { accounts } from './src/matrix-client/api.js';
import { enroll } from './src/matrix-client/crypto.js';
import { readFile } from 'node:fs/promises';
async function run() {
  const cfg = parseConfig(readSetting('RS_CONFIG'), 'client'),
    list = accounts(readSetting('RS_ACCOUNTS'), cfg);
  const settings = JSON.parse(readSetting('RS_CRYPTO'));
  if (list.length !== 1 || !cfg.rooms[settings.room]?.encrypted || process.argv[2] !== 'create')
    throw Error();
  const { agent, device } = list[0]!;
  console.log(
    JSON.stringify(
      await enroll(
        settings.store,
        cfg.org,
        { agent, device },
        (await readFile(settings.passphraseFile, 'utf8')).trim(),
      ),
    ),
  );
}
run().catch(() => {
  console.error('Enrollment refused. Confirm new device, empty store and dedicated passphrase.');
  process.exitCode = 1;
});

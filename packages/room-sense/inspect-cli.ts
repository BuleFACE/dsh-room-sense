import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { inspectConfig } from './src/inspect.js';
const path = process.argv[2];
const format = path ? extname(path).slice(1).toLowerCase() : '';
try {
  if (!path || !['json', 'yaml', 'yml', 'xml', 'ini'].includes(format)) throw Error();
  const meta = statSync(path);
  if (!meta.isFile() || meta.size > 1024 * 1024) throw Error();
  const result = inspectConfig(
    (format === 'yml' ? 'yaml' : format) as Parameters<typeof inspectConfig>[0],
    readFileSync(path),
    process.argv[3],
  );
  console.log(JSON.stringify(result));
  if (!result.valid) process.exitCode = 1;
} catch {
  console.error('请指定 1 MiB 以内的 JSON、YAML、XML 或 INI 配置文件。');
  process.exitCode = 2;
}

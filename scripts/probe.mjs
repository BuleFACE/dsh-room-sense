import { pathToFileURL } from 'node:url';
export async function probe(path, port = process.env.RS_PORT ?? '8090') {
  if (!['/healthz', '/readyz'].includes(path) || !/^[1-9]\d{0,4}$/.test(String(port)) || +port > 65535)
    throw Error('invalid probe');
  const r = await fetch('http://127.0.0.1:' + port + path, {
    signal: AbortSignal.timeout(3500),
    redirect: 'error',
  });
  if (r.status !== 200) return false;
  const body = await r.json();
  return (path === '/readyz' ? body.ready : body.ok) === true;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!(await probe(process.argv[2]).catch(() => false))) process.exitCode = 1;
}

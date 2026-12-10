import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createAppServiceServer, type MatrixEvent } from '../src/http.js';

const HS = 'hs-token-test';

function start(onTransaction: (txn: string, events: readonly MatrixEvent[]) => void = () => {}) {
  const server = createAppServiceServer({
    host: '127.0.0.1',
    port: 0,
    hsToken: HS,
    onTransaction,
    maxBodyBytes: 1024,
  });
  return new Promise<{ base: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

let closer: (() => Promise<void>) | undefined;

afterEach(async () => {
  if (closer) await closer();
  closer = undefined;
});

describe('事务入口', () => {
  it('健康检查', async () => {
    const s = await start();
    closer = s.close;
    const res = await fetch(`${s.base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it('无 token 403', async () => {
    const s = await start();
    closer = s.close;
    const res = await fetch(`${s.base}/_matrix/app/v1/transactions/t1`, { method: 'PUT', body: '{}' });
    expect(res.status).toBe(403);
  });

  it('错 token 403', async () => {
    const s = await start();
    closer = s.close;
    const res = await fetch(`${s.base}/_matrix/app/v1/transactions/t1?access_token=wrong`, {
      method: 'PUT',
      body: '{}',
    });
    expect(res.status).toBe(403);
  });

  it('正确 token 立即返回 {}', async () => {
    const s = await start();
    closer = s.close;
    const res = await fetch(`${s.base}/_matrix/app/v1/transactions/t1?access_token=${HS}`, {
      method: 'PUT',
      body: JSON.stringify({ events: [] }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{}');
  });

  it('Bearer 头同样可用', async () => {
    const s = await start();
    closer = s.close;
    const res = await fetch(`${s.base}/_matrix/app/v1/transactions/t2`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${HS}` },
      body: JSON.stringify({ events: [] }),
    });
    expect(res.status).toBe(200);
  });

  it('事务异步交给回调，事件原样透传', async () => {
    const seen: Array<{ txn: string; events: readonly MatrixEvent[] }> = [];
    const s = await start((txn, events) => seen.push({ txn, events }));
    closer = s.close;

    const evt: MatrixEvent = {
      event_id: '$e1',
      room_id: '!r:x',
      sender: '@a:x',
      type: 'm.room.message',
      content: { body: 'hi' },
    };
    const res = await fetch(`${s.base}/_matrix/app/v1/transactions/tx-9?access_token=${HS}`, {
      method: 'PUT',
      body: JSON.stringify({ events: [evt] }),
    });
    expect(res.status).toBe(200);

    await new Promise((r) => setTimeout(r, 60));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.txn).toBe('tx-9');
    expect(seen[0]?.events[0]?.event_id).toBe('$e1');
  });

  it('超大 body 返回 413', async () => {
    const s = await start();
    closer = s.close;
    const res = await fetch(`${s.base}/_matrix/app/v1/transactions/big?access_token=${HS}`, {
      method: 'PUT',
      body: 'x'.repeat(2000),
    });
    expect(res.status).toBe(413);
  });

  it('GET 事务路径 404', async () => {
    const s = await start();
    closer = s.close;
    const res = await fetch(`${s.base}/_matrix/app/v1/transactions/t1?access_token=${HS}`);
    expect(res.status).toBe(404);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { C7FatalError } from '../src/reconcile.js';
import {
  C7SessionMissingError,
  createC7SnapshotClient,
  parseSnapshot,
} from '../src/c7-snapshot.js';

function client(fetchMock: typeof fetch) {
  return createC7SnapshotClient({
    baseUrl: 'http://c7/',
    token: 'tok',
    fetch: fetchMock,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

describe('C7 snapshot 基线客户端', () => {
  it('200：cursor=0（尚无投影事件）返回基线', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        sessionId: 'sess-1',
        cursor: 0,
        canonicalSequence: -1,
        resyncRequired: false,
        state: { runStatus: 'idle' },
      }),
    );
    const snap = await client(fetchMock as unknown as typeof fetch).fetch('sess-1');

    expect(snap.cursor).toBe(0);
    expect(snap.canonicalSequence).toBe(-1);
    expect(snap.resyncRequired).toBe(false);
    expect(snap.runStatus).toBe('idle');
  });

  it('200：cursor=1234 与 resyncRequired/runStatus 透传', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        sessionId: 'sess-2',
        cursor: 1234,
        canonicalSequence: 42,
        resyncRequired: true,
        state: { runStatus: 'cancelled' },
      }),
    );
    const snap = await client(fetchMock as unknown as typeof fetch).fetch('sess-2');

    expect(snap.cursor).toBe(1234);
    expect(snap.canonicalSequence).toBe(42);
    expect(snap.resyncRequired).toBe(true);
    expect(snap.runStatus).toBe('cancelled');
  });

  it('请求头带 X-Internal-Token，URL 路径与 sessionId 编码正确', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ cursor: 0 }));
    await client(fetchMock as unknown as typeof fetch).fetch('sess 1/2');

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://c7/v1/sessions/sess%201%2F2/agui/snapshot');
    expect((init.headers as Record<string, string>)['X-Internal-Token']).toBe('tok');
  });

  it('401 → C7FatalError，status=401，fail-closed 不重试', async () => {
    const fetchMock = vi.fn(async () => new Response('no', { status: 401 }));
    await expect(
      client(fetchMock as unknown as typeof fetch).fetch('sess-1'),
    ).rejects.toMatchObject({ name: 'C7FatalError', status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('403 → C7FatalError，status=403', async () => {
    const fetchMock = vi.fn(async () => new Response('no', { status: 403 }));
    const err = await client(fetchMock as unknown as typeof fetch)
      .fetch('sess-1')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(C7FatalError);
    expect((err as C7FatalError).status).toBe(403);
  });

  it('404 → C7SessionMissingError，带 sessionId（不等于坏响应）', async () => {
    const fetchMock = vi.fn(async () => new Response('not found', { status: 404 }));
    const err = await client(fetchMock as unknown as typeof fetch)
      .fetch('sess-missing')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(C7SessionMissingError);
    expect((err as C7SessionMissingError).sessionId).toBe('sess-missing');
  });

  it('其它非 2xx（500）抛错，不返回游标', async () => {
    const fetchMock = vi.fn(async () => new Response('boom', { status: 500 }));
    await expect(
      client(fetchMock as unknown as typeof fetch).fetch('sess-1'),
    ).rejects.toThrow(/500/);
  });

  it('坏响应：缺 cursor 直接抛错', () => {
    expect(() => parseSnapshot('s', { canonicalSequence: -1, state: {} })).toThrow(/游标非法/);
  });

  it('坏响应：cursor 是字符串 / 小数 / 负数，一律抛错', () => {
    expect(() => parseSnapshot('s', { cursor: '12' })).toThrow(/游标非法/);
    expect(() => parseSnapshot('s', { cursor: 1.5 })).toThrow(/游标非法/);
    expect(() => parseSnapshot('s', { cursor: -1 })).toThrow(/游标非法/);
  });

  it('坏响应：canonicalSequence / resyncRequired / state / runStatus 类型非法抛错', () => {
    expect(() =>
      parseSnapshot('s', { cursor: 0, canonicalSequence: 'x' }),
    ).toThrow(/canonicalSequence 非法/);
    expect(() =>
      parseSnapshot('s', { cursor: 0, canonicalSequence: -2 }),
    ).toThrow(/canonicalSequence 非法/);
    expect(() =>
      parseSnapshot('s', { cursor: 0, resyncRequired: 'yes' }),
    ).toThrow(/resyncRequired 非法/);
    expect(() => parseSnapshot('s', { cursor: 0, state: [] })).toThrow(/state 非法/);
    expect(() =>
      parseSnapshot('s', { cursor: 0, state: { runStatus: 1 } }),
    ).toThrow(/runStatus 非法/);
    expect(() => parseSnapshot('s', null as unknown as Record<string, unknown>)).toThrow(
      /结构非法/,
    );
  });

  it('坏响应解析任何情况下都不返回游标对象', () => {
    const bad = [
      undefined,
      null,
      [],
      { cursor: NaN },
      { cursor: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const body of bad) {
      expect(() => parseSnapshot('s', body as Record<string, unknown>)).toThrow();
    }
  });
});

import { describe, expect, it, vi } from 'vitest';
import { createMatrixRoomDirectory } from '../src/room.js';

function fetchReturning(body: unknown, status = 200): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

const AGENT = '@dsh-pilot:hs';

describe('createMatrixRoomDirectory', () => {
  it('两人房且含智能体 → 私聊，智能体在房', async () => {
    const f = fetchReturning({ joined: { [AGENT]: {}, '@alice:hs': {} } });
    const dir = createMatrixRoomDirectory({ baseUrl: 'http://hs:8008/', asToken: 'as', fetch: f });
    await expect(dir.facts('!dm:hs', AGENT)).resolves.toEqual({ isDirect: true, agentJoined: true });
  });

  it('三人房 → 不是私聊', async () => {
    const f = fetchReturning({ joined: { [AGENT]: {}, '@alice:hs': {}, '@bob:hs': {} } });
    const dir = createMatrixRoomDirectory({ baseUrl: 'http://hs:8008', asToken: 'as', fetch: f });
    await expect(dir.facts('!group:hs', AGENT)).resolves.toEqual({ isDirect: false, agentJoined: true });
  });

  it('智能体不在成员里 → 不在房且不是私聊', async () => {
    const f = fetchReturning({ joined: { '@dsh-gateway:hs': {}, '@alice:hs': {} } });
    const dir = createMatrixRoomDirectory({ baseUrl: 'http://hs', asToken: 'as', fetch: f });
    await expect(dir.facts('!r:hs', AGENT)).resolves.toEqual({ isDirect: false, agentJoined: false });
  });

  it('查询失败 fail-closed，并按失败 TTL 缓存', async () => {
    const f = vi.fn(async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
    const dir = createMatrixRoomDirectory({ baseUrl: 'http://hs', asToken: 'as', fetch: f });
    await expect(dir.facts('!r:hs', AGENT)).resolves.toEqual({ isDirect: false, agentJoined: false });
    await dir.facts('!r:hs', AGENT);
    expect(vi.mocked(f)).toHaveBeenCalledTimes(1);
  });

  it('成功结果在 TTL 内复用', async () => {
    let now = 0;
    const f = vi.fn(async () => new Response(JSON.stringify({ joined: { [AGENT]: {}, '@a:hs': {} } }), { status: 200 }));
    const dir = createMatrixRoomDirectory({
      baseUrl: 'http://hs',
      asToken: 'as',
      fetch: f as unknown as typeof fetch,
      now: () => now,
      ttlMs: 1000,
    });
    await dir.facts('!dm:hs', AGENT);
    now = 500;
    await dir.facts('!dm:hs', AGENT);
    expect(vi.mocked(f)).toHaveBeenCalledTimes(1);
    now = 1500;
    await dir.facts('!dm:hs', AGENT);
    expect(vi.mocked(f)).toHaveBeenCalledTimes(2);
  });

  it('请求带 AS token 与 user_id', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response(JSON.stringify({ joined: {} }), { status: 200 });
    }) as unknown as typeof fetch;
    const dir = createMatrixRoomDirectory({ baseUrl: 'http://hs', asToken: 'tok', fetch: f });
    await dir.facts('!r:hs', AGENT);
    expect(calls[0]?.url).toBe('http://hs/_matrix/client/v3/rooms/!r%3Ahs/joined_members?user_id=%40dsh-pilot%3Ahs');
    expect((calls[0]?.init?.headers as Record<string, string>)['Authorization']).toBe('Bearer tok');
  });
});

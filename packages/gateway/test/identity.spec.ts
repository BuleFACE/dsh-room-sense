import { describe, expect, it } from 'vitest';
import { ensureUser, joinRoom } from '../src/identity.js';

const opts = {
  homeserverUrl: 'http://synapse:8008',
  asToken: 'as',
  serverName: '192.168.66.10',
};

function mockFetch(routes: Record<string, (init?: RequestInit) => Response>) {
  const calls: string[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push(`${init?.method ?? 'GET'} ${u}`);
    for (const [needle, handler] of Object.entries(routes)) {
      if (u.includes(needle)) return handler(init);
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('ensureUser', () => {
  it('注册成功并设置昵称', async () => {
    const { f, calls } = mockFetch({
      '/register': () => new Response('{"user_id":"@dsh-pilot:192.168.66.10"}', { status: 200 }),
      '/profile/': () => new Response('{}', { status: 200 }),
    });
    const user = await ensureUser({ ...opts, fetch: f }, { localpart: 'dsh-pilot', displayName: '小豆' });
    expect(user.mxid).toBe('@dsh-pilot:192.168.66.10');
    expect(user.userId).toBe('im-dsh-pilot');
    expect(calls.some((c) => c.startsWith('PUT') && c.includes('/profile/'))).toBe(true);
  });

  it('M_USER_IN_USE 视为成功', async () => {
    const { f } = mockFetch({
      '/register': () => new Response('{"errcode":"M_USER_IN_USE"}', { status: 400 }),
      '/profile/': () => new Response('{}', { status: 200 }),
    });
    const user = await ensureUser({ ...opts, fetch: f }, { localpart: 'dsh-pilot', displayName: '小豆' });
    expect(user.mxid).toBe('@dsh-pilot:192.168.66.10');
  });

  it('429 退避后重试', async () => {
    let n = 0;
    const sleeps: number[] = [];
    const { f } = mockFetch({
      '/register': () => {
        n += 1;
        if (n === 1) return new Response('{"errcode":"M_LIMIT_EXCEEDED"}', { status: 429 });
        return new Response('{"user_id":"x"}', { status: 200 });
      },
      '/profile/': () => new Response('{}', { status: 200 }),
    });
    await ensureUser(
      { ...opts, fetch: f, sleep: async (ms) => { sleeps.push(ms); } },
      { localpart: 'dsh-a', displayName: 'A' },
    );
    expect(n).toBe(2);
    expect(sleeps).toEqual([1000]);
  });

  it('其它错误抛出', async () => {
    const { f } = mockFetch({ '/register': () => new Response('bad', { status: 400 }) });
    await expect(ensureUser({ ...opts, fetch: f }, { localpart: 'dsh-x', displayName: 'X' })).rejects.toThrow(/register/);
  });

  it('非 @dsh-* 的 localpart 在发请求前就拒绝', async () => {
    const { f, calls } = mockFetch({});
    await expect(ensureUser({ ...opts, fetch: f }, { localpart: 'alice', displayName: 'A' })).rejects.toThrow(/localpart/);
    expect(calls).toHaveLength(0);
  });
});

describe('joinRoom', () => {
  it('带 user_id 参数调用', async () => {
    const { f, calls } = mockFetch({ '/join/': () => new Response('{"room_id":"!r"}', { status: 200 }) });
    await joinRoom({ ...opts, fetch: f }, '@dsh-pilot:192.168.66.10', '!room:x');
    expect(calls[0]).toContain('user_id=%40dsh-pilot%3A192.168.66.10');
  });

  it('M_FORBIDDEN 只告警不抛', async () => {
    const { f } = mockFetch({ '/join/': () => new Response('{"errcode":"M_FORBIDDEN"}', { status: 403 }) });
    await expect(joinRoom({ ...opts, fetch: f }, '@dsh-pilot:192.168.66.10', '!r:x')).resolves.toBeUndefined();
  });

  it('拒绝跨 homeserver 的 mxid', async () => {
    const { f, calls } = mockFetch({});
    await expect(joinRoom({ ...opts, fetch: f }, '@dsh-pilot:evil.example', '!r:x')).rejects.toThrow(/homeserver/);
    expect(calls).toHaveLength(0);
  });
});

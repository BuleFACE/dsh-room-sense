import { describe, expect, it } from 'vitest';
import { PlatformClient, SessionBusyError } from '../src/platform.js';

function client(fetchImpl: typeof fetch) {
  return new PlatformClient({ baseUrl: 'http://platform:3100', internalToken: 'tok', fetch: fetchImpl });
}

describe('openSession', () => {
  it('带 preset 时写 metadata.agentPreset', async () => {
    let body: Record<string, unknown> = {};
    const f = (async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ sessionId: 's1', cwd: '/workspace' }), { status: 200 });
    }) as unknown as typeof fetch;

    const r = await client(f).openSession({ userId: 'u1', preset: 'pilot' });
    expect(r.sessionId).toBe('s1');
    expect(body['metadata']).toEqual({ agentPreset: 'pilot' });
  });

  it('preset 为空串时不传 metadata', async () => {
    let body: Record<string, unknown> = {};
    const f = (async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ sessionId: 's2', cwd: '' }), { status: 200 });
    }) as unknown as typeof fetch;

    await client(f).openSession({ userId: 'u1', preset: '' });
    expect('metadata' in body).toBe(false);
  });

  it('非 2xx 抛错', async () => {
    const f = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
    await expect(client(f).openSession({ userId: 'u1' })).rejects.toThrow(/500/);
  });
});

describe('turn', () => {
  it('逐行解析 NDJSON', async () => {
    const ndjson = '{"type":"a"}\n{"type":"b"}\n{"type":"c"}';
    const f = (async () => new Response(ndjson, { status: 200 })) as unknown as typeof fetch;
    const seen: string[] = [];
    await client(f).turn('s1', 'hi', (e) => seen.push(String(e['type'])));
    expect(seen).toEqual(['a', 'b', 'c']);
  });

  it('409 抛 SessionBusyError', async () => {
    const f = (async () => new Response('SESSION_BUSY', { status: 409 })) as unknown as typeof fetch;
    await expect(client(f).turn('s1', 'hi')).rejects.toBeInstanceOf(SessionBusyError);
  });

  it('空行与坏行被跳过', async () => {
    const ndjson = '\n\n{"type":"ok"}\nnot-json\n';
    const f = (async () => new Response(ndjson, { status: 200 })) as unknown as typeof fetch;
    const seen: string[] = [];
    await client(f).turn('s1', 'hi', (e) => seen.push(String(e['type'])));
    expect(seen).toEqual(['ok']);
  });
});

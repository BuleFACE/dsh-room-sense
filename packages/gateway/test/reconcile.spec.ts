import { createFakeClock, createSeededRng } from '@dsh-matrix/behavior';
import { describe, expect, it, vi } from 'vitest';
import type { InboundEnvelope } from '../src/bus.js';
import type { AgUiEvent } from '../src/outbound.js';
import type { OutboundTarget } from '../src/outbound-pipeline.js';
import { OutboundPipeline } from '../src/outbound-pipeline.js';
import {
  C7FatalError,
  OutboundReconciler,
  createC7DeltaSource,
  parseDeltaPage,
  type C7DeltaPage,
  type C7DeltaSource,
  type ReconcilePage,
} from '../src/reconcile.js';
import { createMemoryStore } from '../src/store.js';

function page(overrides: Partial<C7DeltaPage> & { cursor: number }): C7DeltaPage {
  return { events: [], hasMore: false, resyncRequired: false, ...overrides };
}

function evt(type: string, extra: Record<string, unknown> = {}): AgUiEvent {
  return { type: type as AgUiEvent['type'], ...extra };
}

function collector() {
  const pages: ReconcilePage[] = [];
  return {
    pages,
    onPage: async (p: ReconcilePage) => {
      pages.push(p);
    },
  };
}

function fixedSource(pages: C7DeltaPage[]): C7DeltaSource & { calls: Array<{ after: number; limit?: number }> } {
  const calls: Array<{ after: number; limit?: number }> = [];
  return {
    calls,
    async read(_sessionId, afterCursor, limit) {
      calls.push({ after: afterCursor, ...(limit !== undefined ? { limit } : {}) });
      const next = pages.shift();
      if (!next) return page({ cursor: afterCursor });
      return next;
    },
  };
}

describe('C7 增量源', () => {
  it('带 afterCursor/limit 拉取，按 AG-UI 规范化事件', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        events: [{ type: 'stream.delta', text: '你' }, { type: 'RUN_FINISHED', runId: 'r1' }],
        cursor: 12,
        hasMore: true,
        resyncRequired: false,
      }),
    );
    const source = createC7DeltaSource({ baseUrl: 'http://c7/', token: 'tok', fetch: fetchMock as unknown as typeof fetch });
    const result = await source.read('sess-1', 3, 50);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://c7/v1/sessions/sess-1/agui/events?afterCursor=3&limit=50');
    expect((init.headers as Record<string, string>)['X-Internal-Token']).toBe('tok');
    expect(result.cursor).toBe(12);
    expect(result.hasMore).toBe(true);
    expect(result.events[0]!.type).toBe('TEXT_MESSAGE_CONTENT');
    expect(result.events[0]!.delta).toBe('你');
  });

  it('401/403 抛 C7FatalError，不重试', async () => {
    const source = createC7DeltaSource({
      baseUrl: 'http://c7',
      token: 'bad',
      fetch: (async () => new Response('no', { status: 401 })) as unknown as typeof fetch,
    });
    await expect(source.read('s', 0)).rejects.toBeInstanceOf(C7FatalError);
  });

  it('坏响应不推进游标：events 非数组或 cursor 非法直接抛错', () => {
    expect(() => parseDeltaPage('s', { events: 'x', cursor: 1 })).toThrow(/events/);
    expect(() => parseDeltaPage('s', { events: [], cursor: '1' })).toThrow(/游标/);
    expect(() => parseDeltaPage('s', { events: [], cursor: -1 })).toThrow(/游标/);
  });
});

describe('断线对账 catchUp', () => {
  it('从已提交游标分页补齐，逐页提交；重复跑不再拉旧页', async () => {
    const store = createMemoryStore();
    const source = fixedSource([
      page({ cursor: 3, events: [evt('TEXT_MESSAGE_CONTENT', { delta: 'a' })], hasMore: true }),
      page({ cursor: 5, events: [evt('RUN_FINISHED', { runId: 'r1' })], hasMore: true }),
      page({ cursor: 5, hasMore: false }),
    ]);
    const { pages, onPage } = collector();
    const reconciler = new OutboundReconciler({ store, source, onPage });

    const first = await reconciler.catchUp('s1');
    expect(first).toMatchObject({ from: 0, cursor: 5, pages: 3, events: 2, drained: true });
    expect(source.calls.map((c) => c.after)).toEqual([0, 3, 5]);
    expect(pages.map((p) => p.deliveryKey)).toEqual(['c7:s1:3', 'c7:s1:5']);
    expect(await store.getCursor('s1')).toBe(5);

    const second = await reconciler.catchUp('s1');
    expect(second.events).toBe(0);
    expect(second.pages).toBe(1);
    expect(source.calls.at(-1)?.after).toBe(5);
    expect(pages).toHaveLength(2);
  });

  it('handler 失败不提交游标；重试重放同一页，deliveryKey 不变（可据此去重）', async () => {
    const store = createMemoryStore();
    const source = fixedSource([
      page({ cursor: 1, events: [evt('RUN_STARTED', { runId: 'r1' })], hasMore: true }),
      page({ cursor: 2, events: [evt('RUN_FINISHED', { runId: 'r1' })], hasMore: false }),
      page({ cursor: 2, events: [evt('RUN_FINISHED', { runId: 'r1' })], hasMore: false }),
    ]);
    const seen: string[] = [];
    let fail = true;
    const reconciler = new OutboundReconciler({
      store,
      source,
      onPage: async (p) => {
        seen.push(p.deliveryKey);
        if (fail && p.cursor === 2) throw new Error('投递失败');
      },
    });

    await expect(reconciler.catchUp('s2')).rejects.toThrow('投递失败');
    expect(await store.getCursor('s2')).toBe(1);

    fail = false;
    const retry = await reconciler.catchUp('s2');
    expect(retry.from).toBe(1);
    expect(retry.cursor).toBe(2);
    // 第一页没有再交一次；第二页以同一个 key 重放
    expect(seen).toEqual(['c7:s2:1', 'c7:s2:2', 'c7:s2:2']);
  });

  it('resyncRequired 交给 onResync 记审计并采用服务端水位，结果显式标记', async () => {
    const store = createMemoryStore();
    await store.setCursor('s3', 2);
    const source = fixedSource([page({ cursor: 40, resyncRequired: true })]);
    const onResync = vi.fn(async () => {});
    const reconciler = new OutboundReconciler({ store, source, onPage: async () => {}, onResync });

    const result = await reconciler.catchUp('s3');
    expect(result.resyncRequired).toBe(true);
    expect(result.cursor).toBe(40);
    expect(onResync).toHaveBeenCalledWith('s3', 40);
    expect(await store.getCursor('s3')).toBe(40);
  });

  it('游标回退视为坏响应，宁可报错也不倒退', async () => {
    const store = createMemoryStore();
    await store.setCursor('s4', 10);
    const reconciler = new OutboundReconciler({
      store,
      source: fixedSource([page({ cursor: 9 })]),
      onPage: async () => {},
    });
    await expect(reconciler.catchUp('s4')).rejects.toThrow(/游标回退/);
    expect(await store.getCursor('s4')).toBe(10);
  });

  it('maxPages 防呆：拉不完时 drained=false，游标停在页边界', async () => {
    const store = createMemoryStore();
    const source = fixedSource([
      page({ cursor: 1, events: [evt('TEXT_MESSAGE_CONTENT', { delta: 'a' })], hasMore: true }),
      page({ cursor: 2, events: [evt('TEXT_MESSAGE_CONTENT', { delta: 'b' })], hasMore: true }),
    ]);
    const reconciler = new OutboundReconciler({ store, source, onPage: async () => {}, maxPages: 1 });

    const result = await reconciler.catchUp('s5');
    expect(result.drained).toBe(false);
    expect(result.cursor).toBe(1);
    expect(await store.getCursor('s5')).toBe(1);
  });

  it('同一会话并发对账合并成一次，不重复推进', async () => {
    const store = createMemoryStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const source: C7DeltaSource = {
      async read(_s, after) {
        await gate;
        return page({ cursor: after + 1, events: [evt('TEXT_MESSAGE_CONTENT', { delta: 'x' })], hasMore: false });
      },
    };
    const onPage = vi.fn(async () => {});
    const reconciler = new OutboundReconciler({ store, source, onPage });

    const a = reconciler.catchUp('s6');
    const b = reconciler.catchUp('s6');
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toBe(rb);
    expect(onPage).toHaveBeenCalledTimes(1);
  });
});

describe('SSE 尾巴续传', () => {
  function sseResponse(frames: Array<{ id: string; data: unknown }>): Response {
    const body = frames
      .map((f) => `id: ${f.id}\nevent: message\ndata: ${JSON.stringify(f.data)}\n\n`)
      .join('');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  it('用已提交游标做 Last-Event-ID，帧 id 落库，重启后接着补', async () => {
    const store = createMemoryStore();
    await store.setCursor('s7', 5);
    const fetchMock = vi.fn(async () =>
      sseResponse([
        { id: '6', data: { type: 'TEXT_MESSAGE_CONTENT', delta: '你' } },
        { id: '8', data: { type: 'RUN_FINISHED', runId: 'r1' } },
      ]),
    );
    const reconciler = new OutboundReconciler({
      store,
      source: { read: async (_s, after) => page({ cursor: after }) },
      onPage: async () => {},
      c7: {
        baseUrl: 'http://c7',
        token: 'tok',
        fetch: fetchMock as unknown as typeof fetch,
        retryBaseMs: 60_000,
      },
    });

    const events: AgUiEvent[] = [];
    const tail = await reconciler.tail('s7', (e) => events.push(e));
    await vi.waitFor(() => expect(events).toHaveLength(2));
    await tail.flush();

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['Last-Event-ID']).toBe('5');
    expect(tail.cursor()).toBe(8);
    expect(await store.getCursor('s7')).toBe(8);
    await tail.close();
  });
});

describe('稳定投递键', () => {
  function envelope(): InboundEnvelope {
    const now = Date.now();
    return {
      schemaVersion: '1.0',
      kind: 'im.inbound',
      orgId: 'corp',
      eventId: '$e1',
      traceId: '$e1',
      sessionId: 'im-dm-0123456789abcdef0123456789abcdef',
      userId: '@alice:hs',
      subjectRef: 'agent:pilot',
      matrix: { eventId: '$e1', roomId: '!dm:hs', threadRoot: '', senderMxid: '@alice:hs' },
      text: '在吗',
      occurredAt: new Date(now).toISOString(),
      deadline: new Date(now + 300_000).toISOString(),
    };
  }

  function stubTarget() {
    const txnIds: Array<string | undefined> = [];
    const sent: string[] = [];
    const target: OutboundTarget = {
      async sendMessage(input) {
        txnIds.push(input.txnId);
        sent.push(input.text);
        return { eventId: `$m${sent.length}` };
      },
      async setTyping() {},
      async react(input) {
        txnIds.push(input.txnId);
      },
    };
    return { target, txnIds, sent };
  }

  const events: AgUiEvent[] = [
    evt('RUN_STARTED', { runId: 'r1' }),
    evt('TEXT_MESSAGE_CONTENT', { delta: '第一段' }),
    evt('RUN_FINISHED', { runId: 'r1' }),
  ];

  it('同一 deliveryKey 重放，txnId 逐个相同（Synapse 去重）', async () => {
    const clock = createFakeClock(0);
    const { target, txnIds, sent } = stubTarget();
    const pipeline = new OutboundPipeline({
      sender: target,
      rng: createSeededRng(7),
      clock,
      sleep: async (ms) => clock.advance(ms),
    });

    await pipeline.deliver(envelope(), events, { deliveryKey: 'c7:s1:9' });
    const first = [...txnIds];
    await pipeline.deliver(envelope(), events, { deliveryKey: 'c7:s1:9' });
    const second = txnIds.slice(first.length);

    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
    expect(sent).toHaveLength(2);
    expect(new Set(first).size).toBe(first.length);
  });

  it('没有 deliveryKey 时不强行指定 txnId（保持旧行为）', async () => {
    const clock = createFakeClock(0);
    const { target, txnIds } = stubTarget();
    const pipeline = new OutboundPipeline({
      sender: target,
      rng: createSeededRng(7),
      clock,
      sleep: async (ms) => clock.advance(ms),
    });
    await pipeline.deliver(envelope(), events);
    expect(txnIds).toEqual([undefined]);
  });
});

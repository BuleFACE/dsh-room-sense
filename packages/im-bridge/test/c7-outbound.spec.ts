import { createFakeClock, createSeededRng } from '@dsh-matrix/behavior';
import {
  C7SessionMissingError,
  createMemoryStore,
  OutboundPipeline,
  type AgUiEvent,
  type C7DeltaPage,
  type C7DeltaSource,
  type C7SnapshotClient,
  type InboundEnvelope,
  type OutboundTarget,
  type Store,
} from '@dsh-matrix/gateway';
import { describe, expect, it, vi } from 'vitest';
import { C7OutboundAdapter } from '../src/c7-outbound.js';

function envelope(): InboundEnvelope {
  const now = Date.now();
  return {
    schemaVersion: '1.0',
    kind: 'im.inbound',
    orgId: 'corp',
    eventId: '$e1',
    traceId: '$e1',
    sessionId: 's1',
    userId: '@alice:hs',
    subjectRef: 'agent:pilot',
    agentLocalpart: 'pilot',
    matrix: { eventId: '$e1', roomId: '!dm:hs', threadRoot: '$e1', senderMxid: '@alice:hs' },
    text: '帮我看下',
    occurredAt: new Date(now).toISOString(),
    deadline: new Date(now + 300_000).toISOString(),
  };
}

const started = (runId: string): AgUiEvent => ({ type: 'RUN_STARTED', runId });
const delta = (text: string): AgUiEvent => ({ type: 'TEXT_MESSAGE_CONTENT', delta: text });
const finished = (runId: string): AgUiEvent => ({ type: 'RUN_FINISHED', runId });

function page(cursor: number, events: AgUiEvent[], hasMore = false): C7DeltaPage {
  return { events, cursor, hasMore, resyncRequired: false };
}

interface SourceCall {
  after: number;
  limit?: number;
}

/** 按队列依次吐页；读空后返回空水位页。 */
function fakeSource(queue: C7DeltaPage[]): C7DeltaSource & { calls: SourceCall[] } {
  const calls: SourceCall[] = [];
  return {
    calls,
    async read(_sessionId, afterCursor, limit) {
      calls.push({ after: afterCursor, ...(limit !== undefined ? { limit } : {}) });
      const next = queue.shift();
      if (!next) return page(afterCursor, []);
      return next;
    },
  };
}

function fakeSnapshot(cursor: number, throws?: Error): C7SnapshotClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async fetch(sessionId) {
      calls.push(sessionId);
      if (throws) throw throws;
      return {
        sessionId,
        cursor,
        canonicalSequence: -1,
        resyncRequired: false,
        state: {},
        runStatus: 'idle',
      };
    },
  };
}

interface SentMessage {
  text: string;
  txnId?: string;
}

function fakeTarget(): { target: OutboundTarget; sent: SentMessage[] } {
  const sent: SentMessage[] = [];
  const target: OutboundTarget = {
    async sendMessage(input) {
      sent.push({ text: input.text, ...(input.txnId !== undefined ? { txnId: input.txnId } : {}) });
      return { eventId: `$m${sent.length}` };
    },
    async setTyping() {},
    async react() {
      return Promise.resolve();
    },
  };
  return { target, sent };
}

interface BuildOptions {
  store: Store;
  source: C7DeltaSource;
  snapshot: C7SnapshotClient;
  target: OutboundTarget;
  pipeline?: OutboundPipeline;
  maxPages?: number;
  maxRounds?: number;
}

function buildAdapter(options: BuildOptions): C7OutboundAdapter {
  const pipeline =
    options.pipeline ??
    new OutboundPipeline({
      sender: options.target,
      rng: createSeededRng(42),
      clock: createFakeClock(0),
      sleep: async () => {},
    });
  return new C7OutboundAdapter({
    store: options.store,
    source: options.source,
    snapshot: options.snapshot,
    pipeline,
    ...(options.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
    ...(options.maxRounds !== undefined ? { maxRounds: options.maxRounds } : {}),
  });
}

describe('C7OutboundAdapter', () => {
  it('一页多 run：每个 run 各投一次，顺序正确', async () => {
    const store = createMemoryStore();
    const source = fakeSource([
      page(10, [
        started('r1'),
        delta('第一'),
        finished('r1'),
        started('r2'),
        delta('第二'),
        finished('r2'),
      ]),
    ]);
    const { target, sent } = fakeTarget();
    const adapter = buildAdapter({ store, source, snapshot: fakeSnapshot(0), target });

    const summary = await adapter.catchUp(envelope(), 's1');

    expect(sent.map((m) => m.text)).toEqual(['第一', '第二']);
    expect(summary.runs).toBe(2);
    expect(summary.drained).toBe(true);
  });

  it('run 跨 2 页：只在收尾页投一次，文本完整', async () => {
    const store = createMemoryStore();
    const source = fakeSource([
      page(10, [started('r1'), delta('前半')], true),
      page(20, [delta('后半'), finished('r1')], false),
    ]);
    const { target, sent } = fakeTarget();
    const adapter = buildAdapter({ store, source, snapshot: fakeSnapshot(0), target });

    const summary = await adapter.catchUp(envelope(), 's1');

    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe('前半后半');
    expect(summary.runs).toBe(1);
  });

  it('首轮 drained=false、第二轮排空：只拉 2 次，汇总正确', async () => {
    const store = createMemoryStore();
    const source = fakeSource([
      page(10, [started('r1'), delta('甲')], true),
      page(20, [finished('r1')], false),
    ]);
    const { target, sent } = fakeTarget();
    const adapter = buildAdapter({ store, source, snapshot: fakeSnapshot(0), target, maxPages: 1 });

    const summary = await adapter.catchUp(envelope(), 's1');

    expect(source.calls.map((c) => c.after)).toEqual([0, 10]);
    expect(summary.rounds).toBe(2);
    expect(summary.cursor).toBe(20);
    expect(summary.drained).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('连拉 3 轮仍 drained=false：停在 3 轮，不无限循环', async () => {
    const store = createMemoryStore();
    const source = fakeSource([
      page(10, [delta('a')], true),
      page(20, [delta('b')], true),
      page(30, [delta('c')], true),
      page(40, [delta('d')], true),
    ]);
    const { target } = fakeTarget();
    const adapter = buildAdapter({ store, source, snapshot: fakeSnapshot(0), target, maxPages: 1, maxRounds: 3 });

    const summary = await adapter.catchUp(envelope(), 's1');

    expect(source.calls).toHaveLength(3);
    expect(summary.rounds).toBe(3);
    expect(summary.drained).toBe(false);
  });

  it('handler 抛错：catchUp 抛出，游标保持原值（setCursor 未推进）', async () => {
    const base = createMemoryStore();
    await base.setCursor('s1', 3);
    const setCursor = vi.fn(async (sid: string, cursor: number) => {
      await base.setCursor(sid, cursor);
    });
    const store: Store = { ...base, setCursor };

    const source = fakeSource([page(10, [started('r1'), delta('炸'), finished('r1')], false)]);
    const failingPipeline = {
      async deliver() {
        throw new Error('deliver 炸了');
      },
    } as unknown as OutboundPipeline;
    const adapter = buildAdapter({
      store,
      source,
      snapshot: fakeSnapshot(0),
      target: fakeTarget().target,
      pipeline: failingPipeline,
    });

    await expect(adapter.catchUp(envelope(), 's1')).rejects.toThrow('deliver 炸了');
    expect(setCursor).not.toHaveBeenCalled();
    expect(await store.getCursor('s1')).toBe(3);
  });

  it('同页重放：两轮 catchUp 后 txnId 集合完全相同，不产生新消息号', async () => {
    const store = createMemoryStore();
    const replayPage = page(10, [started('r1'), delta('重放'), finished('r1')], false);
    const calls: SourceCall[] = [];
    const source: C7DeltaSource = {
      async read(_sessionId, afterCursor) {
        calls.push({ after: afterCursor });
        return replayPage;
      },
    };
    const { target, sent } = fakeTarget();
    const adapter = buildAdapter({ store, source, snapshot: fakeSnapshot(0), target });

    await adapter.catchUp(envelope(), 's1');
    const firstTxns = sent.map((m) => m.txnId);

    await adapter.catchUp(envelope(), 's1');
    const secondTxns = sent.slice(firstTxns.length).map((m) => m.txnId);

    expect(firstTxns.length).toBeGreaterThan(0);
    expect(secondTxns).toEqual(firstTxns);
    expect(new Set(firstTxns)).toEqual(new Set(secondTxns));
  });

  it('基线：游标 0 + snapshot.cursor=42 → setCursor(42)，catchUp 从 42 开始', async () => {
    const store = createMemoryStore();
    const source = fakeSource([page(45, [delta('x')], false)]);
    const { target } = fakeTarget();
    const adapter = buildAdapter({ store, source, snapshot: fakeSnapshot(42), target });

    await adapter.ensureBaseline('s1');
    expect(await store.getCursor('s1')).toBe(42);

    await adapter.catchUp(envelope(), 's1');
    expect(source.calls[0]?.after).toBe(42);
  });

  it('基线：本地游标非 0 不读 snapshot', async () => {
    const store = createMemoryStore();
    await store.setCursor('s1', 7);
    const snapshot = fakeSnapshot(42);
    const { target } = fakeTarget();
    const adapter = buildAdapter({ store, source: fakeSource([]), snapshot, target });

    await adapter.ensureBaseline('s1');

    expect(snapshot.calls).toHaveLength(0);
    expect(await store.getCursor('s1')).toBe(7);
  });

  it('snapshot 404 错误原样上抛，不重试不吞', async () => {
    const store = createMemoryStore();
    const missing = new C7SessionMissingError('s1', '会话不存在');
    const { target } = fakeTarget();
    const adapter = buildAdapter({
      store,
      source: fakeSource([]),
      snapshot: fakeSnapshot(0, missing),
      target,
    });

    await expect(adapter.ensureBaseline('s1')).rejects.toBe(missing);
  });

  it('错误 run 走 RUN_ERROR 终态事件，进管线失败回执分支', async () => {
    const store = createMemoryStore();
    const source = fakeSource([
      page(10, [
        started('e1'),
        delta('半句'),
        { type: 'RUN_ERROR', message: 'boom', runId: 'e1' },
      ]),
    ]);
    const { target, sent } = fakeTarget();
    const adapter = buildAdapter({ store, source, snapshot: fakeSnapshot(0), target });

    const summary = await adapter.catchUp(envelope(), 's1');

    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('boom');
    expect(summary.runs).toBe(1);
  });
});

import { createFakeClock, createSeededRng } from '@dsh-matrix/behavior';
import {
  createMemoryStore,
  GatewayApp,
  loadConfig,
  type InboundEnvelope,
  type MatrixEvent,
  type PlatformClient,
  type Publisher,
  type Store,
} from '@dsh-matrix/gateway';
import { ImBridge } from '@dsh-matrix/im-bridge';
import { describe, expect, it, vi } from 'vitest';

/**
 * 恢复与幂等端到端（#24，判据 9 / 10）。
 *
 * 这里不拉真 Matrix/NATS：用内存 store 充当"跨进程持久层"，
 * 新实例共享同一个 store 就等价于一次重启——幂等记录还在，内存缓冲没了。
 */

const env = {
  MATRIX_SERVER_NAME: '192.168.66.10',
  MATRIX_AS_TOKEN: 'as',
  MATRIX_HS_TOKEN: 'hs',
  PLATFORM_INTERNAL_TOKEN: 'p',
  C7_INTERNAL_TOKEN: 'c',
  GW_PG_URL: 'postgres://x',
  DSH_ORG_ID: 'corp',
};

const DM = '!dm-dsh-pilot:192.168.66.10';
const ALICE = '@alice:192.168.66.10';

function msg(id: string, body: string): MatrixEvent {
  return { event_id: id, room_id: DM, sender: ALICE, type: 'm.room.message', content: { msgtype: 'm.text', body } };
}

function redact(id: string, target: string): MatrixEvent {
  return { event_id: id, room_id: DM, sender: ALICE, type: 'm.room.redaction', content: { redacts: target } };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

/** 假时钟从 0 起算，信封里的 deadline 是 1970；喂给 bridge 前换成真实未来时间。 */
function live(envelope: InboundEnvelope): InboundEnvelope {
  return { ...envelope, deadline: new Date(Date.now() + 300_000).toISOString() };
}

interface Harness {
  readonly app: GatewayApp;
  readonly clock: ReturnType<typeof createFakeClock>;
  readonly published: Array<{ subject: string; envelope: InboundEnvelope; msgId: string }>;
  readonly store: Store;
}

/** 每次调用得到一套新"进程"；传入同一个 store 即模拟重启。 */
function boot(store: Store = createMemoryStore()): Harness {
  const clock = createFakeClock(0);
  const published: Harness['published'] = [];
  const publisher: Publisher = {
    async publish(subject, data, options) {
      published.push({
        subject,
        envelope: JSON.parse(new TextDecoder().decode(data)) as InboundEnvelope,
        msgId: options.msgId,
      });
    },
    async close() {},
  };
  const app = new GatewayApp({
    config: loadConfig(env),
    store,
    publisher,
    platform: {} as PlatformClient,
    roomDirectory: { async facts() { return { isDirect: true, agentJoined: true }; } },
    rng: createSeededRng(7),
    clock,
  });
  return { app, clock, published, store };
}

function platformStub(overrides: Partial<PlatformClient> = {}): PlatformClient {
  return {
    async openSession() {
      return { sessionId: 'im-dm-0123456789abcdef0123456789abcdef', cwd: '/w' };
    },
    async turn(_id: string, _text: string, onEvent?: (event: Record<string, unknown>) => void) {
      onEvent?.({ type: 'stream.delta', text: '收到' });
    },
    async deleteSession() {},
    ...overrides,
  } as unknown as PlatformClient;
}

describe('判据 9：重复投递只处理一次', () => {
  it('网关重启后，同一 event_id 不会二次投递', async () => {
    const store = createMemoryStore();
    const first = boot(store);
    await first.app.handleEvent(msg('$r1', '重启前那句'));
    first.clock.advance(1300);
    await tick();
    expect(first.published).toHaveLength(1);

    // 优雅停机：缓冲冲干净
    await first.app.close();

    // 新进程 + 同一持久层；Synapse 又把同一个事务推了一遍
    const second = boot(store);
    await second.app.handleEvent(msg('$r1', '重启前那句'));
    second.clock.advance(5000);
    await tick();
    expect(second.published).toHaveLength(0);
    expect(await store.hasProcessed('$r1')).toBe(true);
    await second.app.close();
  });

  it('停机时缓冲里的消息会冲出去，重启后重投不双发', async () => {
    const store = createMemoryStore();
    const first = boot(store);
    await first.app.handleEvent(msg('$r2', '还没来得及合并的一句'));
    expect(first.published).toHaveLength(0);

    await first.app.close(); // flushAll
    expect(first.published).toHaveLength(1);

    const second = boot(store);
    await second.app.handleEvent(msg('$r2', '还没来得及合并的一句'));
    second.clock.advance(5000);
    await tick();
    expect(second.published).toHaveLength(0);
    await second.app.close();
  });

  it('NATS 重投不双发：同一信封跑两遍，平台只执行一次', async () => {
    const first = boot();
    await first.app.handleEvent(msg('$dup', '在吗'));
    first.clock.advance(1300);
    await tick();
    expect(first.published).toHaveLength(1);
    const envelope = live(first.published[0]!.envelope);

    const turn = vi.fn(async (_id: string, _text: string, onEvent?: (e: Record<string, unknown>) => void) => {
      onEvent?.({ type: 'stream.delta', text: '在' });
    });
    const onRun = vi.fn(async (_env: InboundEnvelope, _events: readonly Record<string, unknown>[]) => {});
    const platform = platformStub({ turn } as Partial<PlatformClient>);

    const bridge = new ImBridge({ platform, store: first.store, onRun });
    expect(await bridge.handle(envelope)).toBe('ok');
    expect(turn).toHaveBeenCalledTimes(1);

    // 同进程重投（ack 丢失后立刻再来一次）
    expect(await bridge.handle(envelope)).toBe('skipped');
    expect(turn).toHaveBeenCalledTimes(1);

    // 进程重启后重投：收据在持久层，仍然只执行一次
    const restarted = new ImBridge({ platform, store: first.store, onRun });
    expect(await restarted.handle(envelope)).toBe('skipped');
    expect(turn).toHaveBeenCalledTimes(1);
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it('平台执行失败时不落收据，重投会重试（至少一次）', async () => {
    const { published, store, clock, app } = boot();
    await app.handleEvent(msg('$retry', '这句第一次会失败'));
    clock.advance(1300);
    await tick();
    const envelope = live(published[0]!.envelope);

    let attempts = 0;
    const platform = platformStub({
      async turn(_id: string, _text: string, onEvent?: (e: Record<string, unknown>) => void) {
        attempts += 1;
        if (attempts === 1) throw new Error('turn timeout 30000ms');
        onEvent?.({ type: 'stream.delta', text: '第二次成功' });
      },
    } as Partial<PlatformClient>);

    const bridge = new ImBridge({ platform, store, onError: async () => {} });
    await expect(bridge.handle(envelope)).rejects.toThrow('turn timeout');
    expect(await store.hasProcessed(`run:${envelope.eventId}`)).toBe(false);

    expect(await bridge.handle(envelope)).toBe('ok');
    expect(attempts).toBe(2);
    expect(await store.hasProcessed(`run:${envelope.eventId}`)).toBe(true);
    await app.close();
  });
});

describe('判据 10：发送中用户撤回', () => {
  it('缓冲内撤回后，这条不再出现在 turn 里', async () => {
    const { app, clock, published } = boot();
    await app.handleEvent(msg('$a1', '这句保留'));
    await app.handleEvent(msg('$a2', '这句要撤回'));
    await app.handleEvent(redact('$r1', '$a2'));

    clock.advance(1300);
    await tick();
    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.text).toBe('这句保留');
    await app.close();
  });

  it('桶里唯一的消息被撤回 → 不产生 turn', async () => {
    const { app, clock, published } = boot();
    await app.handleEvent(msg('$b1', '发错了'));
    await app.handleEvent(redact('$r2', '$b1'));

    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(0);
    await app.close();
  });

  it('已 flush 的不动，只留审计', async () => {
    const { app, clock, published, store } = boot();
    await app.handleEvent(msg('$c1', '已经发出去了'));
    clock.advance(1300);
    await tick();
    expect(published).toHaveLength(1);

    await app.handleEvent(redact('$r3', '$c1'));
    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(1);

    const audit = (await store.listAudit?.()) ?? [];
    expect(audit.some((e) => e.action === 'message.recall_missed')).toBe(true);
    await app.close();
  });

  it('撤回事件不影响别的桶', async () => {
    const { app, clock, published } = boot();
    const other = '@bob:192.168.66.10';
    await app.handleEvent(msg('$a', '我这条要撤'));
    await app.handleEvent({
      event_id: '$x',
      room_id: '!dm-bob:192.168.66.10',
      sender: other,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: '别人那句' },
    });
    await app.handleEvent(redact('$r4', '$a'));

    clock.advance(1300);
    await tick();
    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.text).toBe('别人那句');
    await app.close();
  });
});

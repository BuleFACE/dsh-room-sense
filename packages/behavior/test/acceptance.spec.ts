import { describe, expect, it } from 'vitest';
import { createFakeClock } from '../src/clock.js';
import { computeDelay, DEFAULT_DELAY, type DispatchPayload, Dispatcher } from '../src/dispatcher.js';
import { parseDsl } from '../src/dsl.js';
import { type InboundMessage, Merger, type MergedTurn } from '../src/merger.js';
import { createSeededRng, triangular } from '../src/rng.js';
import { WaitController } from '../src/wait.js';

/**
 * docs/02-行为契约-v3.md §8 的 13 条验收判据。
 * 每条一个 it，编号与文档一一对应；11–13 必须用固定种子。
 */

const msg = (id: string, text: string, at: number): InboundMessage => ({
  orgId: 'org-a',
  senderId: 'u-123',
  messageId: id,
  text,
  receivedAt: at,
});

function harness() {
  const clock = createFakeClock(0);
  const turns: MergedTurn[] = [];
  const sent: DispatchPayload[] = [];
  const sleeps: number[] = [];
  const expiries: string[] = [];

  const merger = new Merger({
    rng: createSeededRng(101),
    clock,
    resolveSessionKey: (orgId, senderId) => `butler:${orgId}#${senderId}`,
    onFlush: (turn) => {
      turns.push(turn);
    },
  });

  const waits = new WaitController({
    rng: createSeededRng(202),
    clock,
    onExpire: (state) => {
      expiries.push(state.runId);
    },
  });

  const dispatcher = new Dispatcher({
    rng: createSeededRng(303),
    send: async (payload) => {
      sent.push(payload);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  return { clock, turns, sent, sleeps, expiries, merger, waits, dispatcher };
}

describe('验收判据', () => {
  it('#1 三条消息间隔 500ms → 1 个 turn，merged_count=3', () => {
    const { clock, turns, merger } = harness();
    merger.push(msg('m1', '那个报告我看了，但是', 0));
    clock.advance(500);
    merger.push(msg('m2', '数据好像不对', 500));
    clock.advance(500);
    merger.push(msg('m3', '你看下第三页', 1000));
    clock.advance(1300);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.mergedCount).toBe(3);
  });

  it('#2 管家输出 ::(wait 75s) + 追问 → 暂停投递，进入等待', async () => {
    const { clock, sent, expiries, dispatcher, waits } = harness();
    const { segments, hasWait } = parseDsl(':: 我先看看\n::(wait 75s)\n:: 还在吗');
    const result = await dispatcher.run('butler:org-a#u-123', segments);

    expect(hasWait).toBe(true);
    expect(result.stoppedAtWait).toBe(true);
    expect(sent).toHaveLength(1);

    const waitSeg = segments.find((s) => s.kind === 'wait');
    const delayMs = waitSeg && 'minMs' in waitSeg ? waitSeg.minMs : 52_500;
    waits.arm({
      sessionKey: 'butler:org-a#u-123',
      orgId: 'org-a',
      senderId: 'u-123',
      runId: 'r1',
      followUp: [],
      delayMs,
    });

    clock.advance(delayMs - 1);
    expect(expiries).toHaveLength(0);
    clock.advance(1);
    expect(expiries).toEqual(['r1']);
  });

  it('#3 等待期间用户补充 → 取消等待，追问不出现', () => {
    const { clock, expiries, waits } = harness();
    waits.arm({
      sessionKey: 'butler:org-a#u-123',
      orgId: 'org-a',
      senderId: 'u-123',
      runId: 'r1',
      followUp: [],
      delayMs: 60_000,
    });
    expect(waits.cancelBySender('org-a', 'u-123')).toBe(true);
    clock.advance(120_000);
    expect(expiries).toHaveLength(0);
  });

  it('#4 等待到期无补充 → 追问只投一次', () => {
    const { clock, expiries, waits } = harness();
    waits.arm({
      sessionKey: 'butler:org-a#u-123',
      orgId: 'org-a',
      senderId: 'u-123',
      runId: 'r1',
      followUp: [],
      delayMs: 45_000,
    });
    clock.advance(45_000);
    clock.advance(300_000);
    expect(expiries).toEqual(['r1']);
  });

  it('#5 管家不输出 ::(wait) → 一切照常，零干预', async () => {
    const { sent, expiries, dispatcher, waits } = harness();
    const { segments, hasWait } = parseDsl(':: 好\n:: 我马上处理');
    expect(hasWait).toBe(false);
    await dispatcher.run('butler:org-a#u-123', segments);
    expect(sent).toHaveLength(2);
    expect(expiries).toHaveLength(0);
    expect(waits.has('org-a', 'u-123')).toBe(false);
  });

  it('#6 引擎输出 3 条 :: → IM 收 3 条，间隔各不相同', async () => {
    const { sent, sleeps, dispatcher } = harness();
    const { segments } = parseDsl(':: 第一句\n:: 第二句稍微长一点\n:: 第三句');
    const result = await dispatcher.run('butler:org-a#u-123', segments);
    expect(result.sent).toBe(3);
    expect(sent).toHaveLength(3);
    expect(new Set(sleeps).size).toBe(sleeps.length);
  });

  it('#7 引擎输出 ::(2s) → 实际间隔落在 1.4–2.6s', async () => {
    const { sleeps, dispatcher } = harness();
    const { segments } = parseDsl(':: 好\n::(2s)\n:: 继续');
    await dispatcher.run('butler:org-a#u-123', segments);
    expect(sleeps.some((ms) => ms >= 1400 && ms <= 2600)).toBe(true);
  });

  it('#8 无 :: 的整段 → 1 条，内容完整', async () => {
    const { sent, dispatcher } = harness();
    const input = '这是完整一段话，\n有两行，还有标点。';
    const { segments } = parseDsl(input);
    await dispatcher.run('butler:org-a#u-123', segments);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'message', text: input });
  });

  it('#9 重复投递同一条 webhook → 只处理一次', () => {
    const { clock, turns, merger } = harness();
    merger.push(msg('dup', '在吗', 0));
    merger.push(msg('dup', '在吗', 0));
    clock.advance(1300);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.mergedCount).toBe(1);
  });

  it('#10 发送中用户撤回 → 缓冲移除，已发的不动', () => {
    const { clock, turns, merger } = harness();
    merger.push(msg('m1', '已发', 0));
    clock.advance(1300);
    expect(turns).toHaveLength(1);

    merger.push(msg('m2', '要撤回的', 2000));
    merger.push(msg('m3', '留下的', 2000));
    expect(merger.remove('org-a', 'u-123', 'm2')).toBe(true);
    clock.advance(1500);
    expect(turns[1]?.text).toBe('留下的');
  });

  it('#11 采样 1000 次短窗 → 100% 落在 [600,1200]', () => {
    const rng = createSeededRng(404);
    const samples = Array.from({ length: 1000 }, () => triangular({ min: 600, mode: 750, max: 1200 }, rng));
    expect(samples.every((v) => v >= 600 && v <= 1200)).toBe(true);
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    // 契约参数的理论均值是 850；判据 11 的 700–800 与参数冲突，见 docs/02 附录。
    expect(mean).toBeGreaterThan(800);
    expect(mean).toBeLessThan(900);
  });

  it('#12 连续 20 条延迟 → 相邻差值不为常数，无单调趋势', () => {
    const rng = createSeededRng(505);
    const delays = Array.from({ length: 20 }, (_, i) => computeDelay(12 + i, DEFAULT_DELAY, rng));
    const diffs = delays.slice(1).map((v, i) => v - (delays[i] ?? 0));
    expect(new Set(diffs.map((d) => d.toFixed(3))).size).toBeGreaterThan(15);
    const monotone =
      delays.every((v, i) => i === 0 || v >= (delays[i - 1] ?? 0)) ||
      delays.every((v, i) => i === 0 || v <= (delays[i - 1] ?? 0));
    expect(monotone).toBe(false);
  });

  it('#13 注入固定种子跑两次 → 采样序列完全一致', () => {
    const a: number[] = [];
    const b: number[] = [];
    const r1 = createSeededRng(606);
    const r2 = createSeededRng(606);
    for (let i = 0; i < 200; i += 1) {
      a.push(triangular({ min: 600, mode: 750, max: 1200 }, r1));
      b.push(triangular({ min: 600, mode: 750, max: 1200 }, r2));
    }
    expect(a).toEqual(b);
  });
});

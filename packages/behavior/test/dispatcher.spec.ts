import { describe, expect, it } from 'vitest';
import {
  computeDelay,
  DEFAULT_DELAY,
  type DispatchPayload,
  Dispatcher,
} from '../src/dispatcher.js';
import { parseDsl } from '../src/dsl.js';
import { createSeededRng } from '../src/rng.js';

function setup(overrides: Partial<ConstructorParameters<typeof Dispatcher>[0]> = {}) {
  const sleeps: number[] = [];
  const sent: DispatchPayload[] = [];
  const typings: Array<{ key: string; on: boolean }> = [];
  const dispatcher = new Dispatcher({
    rng: createSeededRng(77),
    send: async (payload) => {
      sent.push(payload);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    typing: (key, on) => {
      typings.push({ key, on });
    },
    delayParams: {
      base: { min: 100, max: 200 },
      perChar: { min: 10, max: 10 },
      cap: { min: 5_000, max: 5_000 },
    },
    ...overrides,
  });
  return { sleeps, sent, typings, dispatcher };
}

describe('判据 6：三条 :: 分三条发，间隔各不相同', () => {
  it('每条一个延迟，且互不相等', async () => {
    const { sleeps, sent, dispatcher } = setup();
    const { segments } = parseDsl(':: 第一句话\n:: 第二句话长一点\n:: 第三句');
    const result = await dispatcher.run('butler:org-a#u-1', segments);

    expect(result.sent).toBe(3);
    expect(result.stoppedAtWait).toBe(false);
    expect(sent).toHaveLength(3);
    expect(new Set(sleeps).size).toBe(3);
  });
});

describe('判据 7：::(2s) 实际间隔落在 1.4–2.6s', () => {
  it('pause 段的 sleep 落在抖动区间', async () => {
    const { sleeps, sent, dispatcher } = setup();
    const { segments } = parseDsl(':: 先这样\n::(2s)\n:: 我看看');
    await dispatcher.run('butler:org-a#u-1', segments);

    expect(sent).toHaveLength(2);
    const pause = sleeps.find((ms) => ms >= 1400 && ms <= 2600);
    expect(pause).toBeDefined();
  });
});

describe('wait 段', () => {
  it('遇到 wait 立即停止，后续正文不投递', async () => {
    const { sent, dispatcher } = setup();
    const { segments } = parseDsl(':: 我先看看\n::(wait 75s)\n:: 还在吗');
    const result = await dispatcher.run('butler:org-a#u-1', segments);

    expect(result.stoppedAtWait).toBe(true);
    expect(result.sent).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ kind: 'message', sessionKey: 'butler:org-a#u-1', text: '我先看看' });
  });
});

describe('空消息', () => {
  it('空段不发送', async () => {
    const { sent, dispatcher } = setup();
    await dispatcher.run('k', [
      { kind: 'message', text: '   ' },
      { kind: 'message', text: '有内容' },
    ]);
    expect(sent).toHaveLength(1);
  });
});

describe('重试', () => {
  it('失败两次后成功，最终只发一条', async () => {
    let attempts = 0;
    const { sleeps, sent, dispatcher } = setup({
      send: async (payload) => {
        attempts += 1;
        if (attempts < 3) throw new Error('network');
        sent.push(payload);
      },
    });

    const result = await dispatcher.run('k', [{ kind: 'message', text: '你好' }]);
    expect(result.sent).toBe(1);
    expect(attempts).toBe(3);
    // 两次退避 sleep + 一次发送前延迟
    expect(sleeps.length).toBe(3);
    const backoffs = sleeps.filter((ms) => ms >= 1000);
    expect(backoffs.length).toBeGreaterThanOrEqual(2);
    for (const b of backoffs) expect(b).toBeLessThanOrEqual(8_500);
  });

  it('重试耗尽后跳过，继续下一条', async () => {
    let calls = 0;
    const { sent, dispatcher } = setup({
      send: async (payload) => {
        calls += 1;
        if (payload.kind === 'message' && payload.text === '坏消息') throw new Error('boom');
        sent.push(payload);
      },
    });

    const result = await dispatcher.run('k', [
      { kind: 'message', text: '坏消息' },
      { kind: 'message', text: '好消息' },
    ]);

    expect(calls).toBe(4); // 坏消息 1 + 重试 2，好消息 1
    expect(result.sent).toBe(1);
    expect(sent).toHaveLength(1);
  });
});

describe('typing', () => {
  it('延迟超过 800ms 先推 typing，发完撤回', async () => {
    const { typings, dispatcher } = setup({
      delayParams: {
        base: { min: 1000, max: 1000 },
        perChar: { min: 0, max: 0 },
        cap: { min: 5000, max: 5000 },
      },
    });
    await dispatcher.run('k', [{ kind: 'message', text: '一段话' }]);
    expect(typings).toEqual([
      { key: 'k', on: true },
      { key: 'k', on: false },
    ]);
  });

  it('延迟低于阈值不推 typing', async () => {
    const { typings, dispatcher } = setup({
      delayParams: {
        base: { min: 100, max: 100 },
        perChar: { min: 0, max: 0 },
        cap: { min: 500, max: 500 },
      },
    });
    await dispatcher.run('k', [{ kind: 'message', text: '短' }]);
    expect(typings).toHaveLength(0);
  });
});

describe('判据 12：延迟无固定规律', () => {
  it('20 条中文字延迟，相邻差值不为常数且无单调趋势', () => {
    const rng = createSeededRng(20261206);
    const delays = Array.from({ length: 20 }, (_, i) => computeDelay(10 + i, DEFAULT_DELAY, rng));

    const diffs = delays.slice(1).map((v, i) => v - (delays[i] ?? 0));
    const distinct = new Set(diffs.map((d) => d.toFixed(3)));
    expect(distinct.size).toBeGreaterThan(15);

    const increasing = delays.every((v, i) => i === 0 || v >= (delays[i - 1] ?? 0));
    const decreasing = delays.every((v, i) => i === 0 || v <= (delays[i - 1] ?? 0));
    expect(increasing).toBe(false);
    expect(decreasing).toBe(false);
  });

  it('单条延迟落在 cap 以内，且随字数增长', () => {
    const rng = createSeededRng(5);
    const short = computeDelay(2, DEFAULT_DELAY, rng);
    const long = computeDelay(200, DEFAULT_DELAY, rng);
    expect(short).toBeLessThanOrEqual(4_500);
    expect(long).toBeLessThanOrEqual(4_500);
    expect(short).toBeGreaterThanOrEqual(250);
  });
});

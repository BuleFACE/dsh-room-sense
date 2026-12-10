import { describe, expect, it } from 'vitest';
import { createFakeClock, type FakeClock } from '../src/clock.js';
import { type DispatchPayload, Dispatcher } from '../src/dispatcher.js';
import { type InboundMessage, Merger, type MergedTurn } from '../src/merger.js';
import { createSeededRng } from '../src/rng.js';
import { WaitController, type WaitState } from '../src/wait.js';

/**
 * #10 MG-01-I7：定时器边界。
 *
 * 只覆盖时间语义，不重复测业务判据：
 * - 假时钟精确到 1ms，提前不触发、到点只触发一次；
 * - 同桶重置短窗不累积定时器，硬顶与短窗互不重复；
 * - 多桶并发时各桶独立，dispose 清空全部计时器；
 * - flushAll 等所有异步回调结束，不悬挂；
 * - Dispatcher 的 pause 也走注入时钟，不依赖真实等待。
 */

const FIXED_WINDOW = { min: 100, mode: 100, max: 100 } as const;
const WIDE_HARD_CAP = { min: 60_000, max: 60_000 } as const;

function msg(senderId: string, messageId: string, text: string, receivedAt: number): InboundMessage {
  return { orgId: 'org-a', senderId, messageId, text, receivedAt };
}

interface MergerHarnessOptions {
  readonly shortWindow?: { readonly min: number; readonly mode: number; readonly max: number };
  readonly hardCap?: { readonly min: number; readonly max: number };
  readonly onFlush?: (turn: MergedTurn) => void | Promise<void>;
}

function mergerHarness(options: MergerHarnessOptions = {}): {
  readonly clock: FakeClock;
  readonly turns: MergedTurn[];
  readonly merger: Merger;
} {
  const clock = createFakeClock(0);
  const turns: MergedTurn[] = [];
  const merger = new Merger({
    rng: createSeededRng(17),
    clock,
    shortWindow: options.shortWindow ?? FIXED_WINDOW,
    hardCap: options.hardCap ?? WIDE_HARD_CAP,
    resolveSessionKey: (orgId, senderId) => `butler:${orgId}#${senderId}`,
    onFlush:
      options.onFlush ??
      ((turn) => {
        turns.push(turn);
      }),
  });
  return { clock, turns, merger };
}

describe('假时钟边界', () => {
  it('短窗提前 1ms 不触发，到点只触发一次', () => {
    const { clock, turns, merger } = mergerHarness();
    merger.push(msg('u-1', 'm1', '在吗', 0));
    expect(clock.pending()).toBe(2); // 短窗 + 硬顶

    clock.advance(99);
    expect(turns).toHaveLength(0);

    clock.advance(1);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.messageIds).toEqual(['m1']);
    expect(clock.pending()).toBe(0);

    clock.advance(60_000);
    expect(turns).toHaveLength(1);
  });

  it('硬顶到点强制 flush，随后短窗不再重复', () => {
    const { clock, turns, merger } = mergerHarness({
      shortWindow: { min: 60_000, mode: 60_000, max: 60_000 },
      hardCap: { min: 500, max: 500 },
    });
    merger.push(msg('u-1', 'm1', '刷屏', 0));
    expect(clock.pending()).toBe(2);

    clock.advance(499);
    expect(turns).toHaveLength(0);

    clock.advance(1);
    expect(turns).toHaveLength(1);
    expect(clock.pending()).toBe(0);

    clock.advance(60_000);
    expect(turns).toHaveLength(1);
  });

  it('同桶连续消息重置短窗，定时器数量不增长', () => {
    const { clock, turns, merger } = mergerHarness();
    for (let i = 0; i < 5; i += 1) {
      merger.push(msg('u-1', `m${i}`, `第${i}条`, clock.now()));
      expect(clock.pending()).toBe(2);
    }

    clock.advance(99);
    expect(turns).toHaveLength(0);

    merger.push(msg('u-1', 'm5', '最后一条', clock.now()));
    expect(clock.pending()).toBe(2);

    clock.advance(99);
    expect(turns).toHaveLength(0);

    clock.advance(1);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.mergedCount).toBe(6);
    expect(clock.pending()).toBe(0);
  });
});

describe('并发桶', () => {
  it('两个桶各自到点，互不提前或连带', () => {
    const { clock, turns, merger } = mergerHarness();
    merger.push(msg('u-1', 'a1', '甲', 0));
    clock.advance(50);
    merger.push(msg('u-2', 'b1', '乙', 50));
    expect(clock.pending()).toBe(4);

    clock.advance(49); // 99ms：两桶都未到
    expect(turns).toHaveLength(0);

    clock.advance(1); // 100ms：只有甲到点
    expect(turns.map((turn) => turn.senderId)).toEqual(['u-1']);
    expect(clock.pending()).toBe(2);

    clock.advance(49); // 149ms：乙仍未到
    expect(turns).toHaveLength(1);

    clock.advance(1); // 150ms：乙到点
    expect(turns.map((turn) => turn.senderId)).toEqual(['u-1', 'u-2']);
    expect(clock.pending()).toBe(0);
  });

  it('100 个桶并发到点，全部冲刷且无残留计时器', () => {
    const { clock, turns, merger } = mergerHarness();
    for (let i = 0; i < 100; i += 1) {
      merger.push(msg(`u-${i}`, `m-${i}`, `第${i}桶`, 0));
    }
    expect(clock.pending()).toBe(200);

    clock.advance(100);
    expect(turns).toHaveLength(100);
    expect(new Set(turns.map((turn) => turn.senderId)).size).toBe(100);
    expect(clock.pending()).toBe(0);
  });

  it('dispose 清空 100 个桶的全部计时器且不再回调', () => {
    const { clock, turns, merger } = mergerHarness();
    for (let i = 0; i < 100; i += 1) {
      merger.push(msg(`u-${i}`, `m-${i}`, `第${i}桶`, 0));
    }
    expect(clock.pending()).toBe(200);

    merger.dispose();
    expect(clock.pending()).toBe(0);

    clock.advance(120_000);
    expect(turns).toHaveLength(0);
    expect(merger.hasPending('org-a', 'u-0')).toBe(false);

    merger.dispose(); // 幂等
    expect(clock.pending()).toBe(0);
  });
});

describe('flushAll 不悬挂', () => {
  it('并发冲刷所有桶，等全部异步回调完成才返回', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    const finished: string[] = [];

    const { clock, merger } = mergerHarness({
      onFlush: async (turn) => {
        started.push(turn.senderId);
        await gate;
        finished.push(turn.senderId);
      },
    });

    for (let i = 0; i < 32; i += 1) {
      merger.push(msg(`u-${i}`, `m-${i}`, `第${i}桶`, 0));
    }
    expect(clock.pending()).toBe(64);

    const flushing = merger.flushAll();
    expect(started).toHaveLength(32);
    expect(finished).toHaveLength(0);
    expect(clock.pending()).toBe(0);

    release();
    await flushing;
    expect(finished).toHaveLength(32);
    expect(clock.pending()).toBe(0);
  });
});

describe('WaitController 计时器边界', () => {
  function waitHarness(): {
    readonly clock: FakeClock;
    readonly expiries: string[];
    readonly cancels: string[];
    readonly controller: WaitController;
    readonly followUp: readonly [{ readonly kind: 'message'; readonly text: string }];
  } {
    const clock = createFakeClock(0);
    const expiries: string[] = [];
    const cancels: string[] = [];
    const controller = new WaitController({
      rng: createSeededRng(23),
      clock,
      onExpire: (state: WaitState) => {
        expiries.push(state.runId);
      },
      onCancel: (state: WaitState) => {
        cancels.push(state.runId);
      },
    });
    return { clock, expiries, cancels, controller, followUp: [{ kind: 'message', text: '还在吗' }] };
  }

  function arm(
    controller: WaitController,
    followUp: readonly [{ readonly kind: 'message'; readonly text: string }],
    runId: string,
    delayMs: number,
  ): void {
    controller.arm({
      sessionKey: `butler:org-a#${runId}`,
      orgId: 'org-a',
      senderId: runId,
      runId,
      followUp,
      delayMs,
    });
  }

  it('多个 sender 各自计时，互不取消', () => {
    const { clock, expiries, cancels, controller, followUp } = waitHarness();
    arm(controller, followUp, 'r1', 100);
    arm(controller, followUp, 'r2', 200);
    arm(controller, followUp, 'r3', 300);
    expect(clock.pending()).toBe(3);

    clock.advance(100);
    expect(expiries).toEqual(['r1']);
    expect(clock.pending()).toBe(2);

    clock.advance(100);
    expect(expiries).toEqual(['r1', 'r2']);
    expect(clock.pending()).toBe(1);

    clock.advance(100);
    expect(expiries).toEqual(['r1', 'r2', 'r3']);
    expect(clock.pending()).toBe(0);
    expect(cancels).toHaveLength(0);
  });

  it('取消一个 sender 只清自己的计时器', () => {
    const { clock, expiries, cancels, controller, followUp } = waitHarness();
    arm(controller, followUp, 'r1', 100);
    arm(controller, followUp, 'r2', 200);
    expect(clock.pending()).toBe(2);

    expect(controller.cancelBySender('org-a', 'r1')).toBe(true);
    expect(cancels).toEqual(['r1']);
    expect(clock.pending()).toBe(1);

    clock.advance(100);
    expect(expiries).toHaveLength(0);

    clock.advance(100);
    expect(expiries).toEqual(['r2']);
    expect(clock.pending()).toBe(0);
  });

  it('dispose 清空所有等待计时器且不回调', () => {
    const { clock, expiries, cancels, controller, followUp } = waitHarness();
    for (let i = 1; i <= 5; i += 1) arm(controller, followUp, `r${i}`, i * 100);
    expect(clock.pending()).toBe(5);

    controller.dispose();
    expect(clock.pending()).toBe(0);

    clock.advance(1_000);
    expect(expiries).toHaveLength(0);
    expect(cancels).toHaveLength(0);
    expect(controller.has('org-a', 'r1')).toBe(false);
  });
});

describe('Dispatcher 的 pause', () => {
  it('走注入假时钟，不产生真实等待或悬挂', async () => {
    const clock = createFakeClock(0);
    const sent: DispatchPayload[] = [];
    const dispatcher = new Dispatcher({
      rng: createSeededRng(29),
      clock,
      send: async (payload) => {
        sent.push(payload);
      },
    });

    const running = dispatcher.run('butler:org-a#u-1', [
      { kind: 'pause', minMs: 500, maxMs: 500 },
      { kind: 'wait', minMs: 45_000, maxMs: 150_000, useDefault: true },
    ]);

    expect(clock.pending()).toBe(1);
    clock.advance(499);
    expect(clock.pending()).toBe(1);

    clock.advance(1);
    const result = await running;
    expect(result).toEqual({ sent: 0, stoppedAtWait: true });
    expect(sent).toHaveLength(0);
    expect(clock.pending()).toBe(0);
  });
});

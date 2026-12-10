import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { createFakeClock, type FakeClock } from '../src/clock.js';
import { type InboundMessage, Merger, type MergedTurn } from '../src/merger.js';
import { createSeededRng } from '../src/rng.js';

/**
 * #11 MG-01-I8：1000 桶并发 flush，单核 <200ms。
 *
 * 只测冲刷路径：建桶与入队不计时；每轮 1000 个独立 sender，各 1 条消息，
 * `flushAll()` 一次性并发取出并回调。取 3 轮中位数，避开 JIT/GC 单次抖动。
 * 计时全部走注入假时钟与固定种子 RNG，不依赖真实等待。
 */

const BUCKET_COUNT = 1_000;
const ROUNDS = 3;
const BUDGET_MS = 200;

const FIXED_WINDOW = { min: 60_000, mode: 60_000, max: 60_000 } as const;
const FIXED_HARD_CAP = { min: 120_000, max: 120_000 } as const;

interface PerfHarness {
  readonly clock: FakeClock;
  readonly turns: MergedTurn[];
  readonly merger: Merger;
}

function createHarness(): PerfHarness {
  const clock = createFakeClock(0);
  const turns: MergedTurn[] = [];
  const merger = new Merger({
    rng: createSeededRng(43),
    clock,
    shortWindow: FIXED_WINDOW,
    hardCap: FIXED_HARD_CAP,
    resolveSessionKey: (orgId, senderId) => `butler:${orgId}#${senderId}`,
    onFlush: (turn) => {
      turns.push(turn);
    },
  });
  return { clock, turns, merger };
}

function seedBuckets(merger: Merger, count: number): void {
  for (let i = 0; i < count; i += 1) {
    const message: InboundMessage = {
      orgId: 'org-perf',
      senderId: `u-${i}`,
      messageId: `m-${i}`,
      text: `第${i}条`,
      receivedAt: 0,
    };
    merger.push(message);
  }
}

describe('1000 桶并发 flush', () => {
  it('单核 3 轮中位数 < 200ms，且计时器全部清零', async () => {
    // 预热：让 flushAll / take / Promise.all 路径先跑一遍，不计入样本。
    const warm = createHarness();
    seedBuckets(warm.merger, 100);
    await warm.merger.flushAll();

    const samples: number[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const { clock, turns, merger } = createHarness();
      seedBuckets(merger, BUCKET_COUNT);
      expect(clock.pending()).toBe(BUCKET_COUNT * 2);

      const startedAt = performance.now();
      await merger.flushAll();
      samples.push(performance.now() - startedAt);

      expect(turns).toHaveLength(BUCKET_COUNT);
      expect(new Set(turns.map((turn) => turn.senderId)).size).toBe(BUCKET_COUNT);
      expect(clock.pending()).toBe(0);
    }

    const sorted = [...samples].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? Number.POSITIVE_INFINITY;
    expect(median).toBeLessThan(BUDGET_MS);
  });
});

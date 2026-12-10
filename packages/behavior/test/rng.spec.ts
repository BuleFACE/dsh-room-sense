import { describe, expect, it } from 'vitest';
import { createSeededRng, logNormal, triangular, uniform } from '../src/rng.js';

function mean(xs: readonly number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function median(xs: readonly number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2 : (sorted[mid] ?? 0);
}

describe('三角分布（短窗 T1）', () => {
  it('判据 11：100% 落在 [600,1200]，均值符合理论 850', () => {
    const rng = createSeededRng(42);
    const samples = Array.from({ length: 1000 }, () => triangular({ min: 600, mode: 750, max: 1200 }, rng));

    expect(Math.min(...samples)).toBeGreaterThanOrEqual(600);
    expect(Math.max(...samples)).toBeLessThanOrEqual(1200);

    // 判据 11 已定稿为 800–900（#1，2026-12-06）：(600+750+1200)/3 = 850。
    // 不再采用“众数 550”：600/550/1200 不满足 min <= mode，triangular() 会抛 RangeError。
    const m = mean(samples);
    expect(m).toBeGreaterThan(800);
    expect(m).toBeLessThan(900);
  });

  it('峰值在众数附近：mode 附近区间密度更高', () => {
    const rng = createSeededRng(7);
    const samples = Array.from({ length: 4000 }, () => triangular({ min: 0, mode: 100, max: 1000 }, rng));
    const nearMode = samples.filter((v) => v >= 0 && v <= 200).length;
    const farTail = samples.filter((v) => v >= 800 && v <= 1000).length;
    expect(nearMode).toBeGreaterThan(farTail * 3);
  });

  it('退化区间返回 min', () => {
    expect(triangular({ min: 5, mode: 5, max: 5 }, createSeededRng(1))).toBe(5);
  });

  it('非法参数抛 RangeError', () => {
    expect(() => triangular({ min: 10, mode: 1, max: 5 }, createSeededRng(1))).toThrow(RangeError);
  });
});

describe('对数正态（等待 T_wait）', () => {
  it('全部落在 [45s,150s]，中位数接近 80s', () => {
    const rng = createSeededRng(2026);
    const samples = Array.from(
      { length: 2000 },
      () => logNormal({ median: 80_000, sigma: 0.45, clampMin: 45_000, clampMax: 150_000 }, rng),
    );
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(45_000);
    expect(Math.max(...samples)).toBeLessThanOrEqual(150_000);
    const med = median(samples);
    expect(med).toBeGreaterThan(74_000);
    expect(med).toBeLessThan(86_000);
  });

  it('不是均匀分布：低分位质量明显高于均匀分布', () => {
    const rng = createSeededRng(11);
    const samples = Array.from(
      { length: 3000 },
      () => logNormal({ median: 80_000, sigma: 0.45, clampMin: 45_000, clampMax: 150_000 }, rng),
    );
    // 均匀分布下 P(X<60s) = (60-45)/(150-45) ≈ 0.143；对数正态理论值 ≈ 0.261
    const below60 = samples.filter((v) => v < 60_000).length / samples.length;
    expect(below60).toBeGreaterThan(0.2);
    expect(below60).toBeLessThan(0.35);
  });
});

describe('均匀分布', () => {
  it('落在区间内且均值接近中点', () => {
    const rng = createSeededRng(3);
    const samples = Array.from({ length: 2000 }, () => uniform({ min: 250, max: 550 }, rng));
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(250);
    expect(Math.max(...samples)).toBeLessThanOrEqual(550);
    const m = mean(samples);
    expect(m).toBeGreaterThan(380);
    expect(m).toBeLessThan(420);
  });
});

describe('可复现性（判据 13）', () => {
  it('固定种子两次采样序列完全一致', () => {
    const a: number[] = [];
    const b: number[] = [];
    const r1 = createSeededRng(12345);
    const r2 = createSeededRng(12345);
    for (let i = 0; i < 100; i += 1) {
      a.push(triangular({ min: 600, mode: 750, max: 1200 }, r1));
      b.push(triangular({ min: 600, mode: 750, max: 1200 }, r2));
    }
    expect(a).toEqual(b);
  });

  it('不同种子产生不同序列', () => {
    const r1 = createSeededRng(1);
    const r2 = createSeededRng(2);
    const a = Array.from({ length: 20 }, () => triangular({ min: 600, mode: 750, max: 1200 }, r1));
    const b = Array.from({ length: 20 }, () => triangular({ min: 600, mode: 750, max: 1200 }, r2));
    expect(a).not.toEqual(b);
  });
});

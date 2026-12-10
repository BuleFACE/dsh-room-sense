import { randomInt } from 'node:crypto';

/**
 * 随机源契约。
 *
 * 生产用 crypto.randomInt 包装；测试注入固定种子，采样序列必须完全可复现。
 * 禁止在业务代码里直接调用 Math.random。
 */
export type Rng = () => number; // [0, 1)

/** 三角分布采样：min ≤ mode ≤ max。 */
export interface TriangularParams {
  readonly min: number;
  readonly mode: number;
  readonly max: number;
}

/** 对数正态采样参数；结果截断到 [clampMin, clampMax]。 */
export interface LogNormalParams {
  readonly median: number;
  readonly sigma: number;
  readonly clampMin: number;
  readonly clampMax: number;
}

/** 均匀分布采样。 */
export interface UniformParams {
  readonly min: number;
  readonly max: number;
}

/** 生产用：32 位精度，取自 crypto.randomInt，不可预测。 */
export function createCryptoRng(): Rng {
  return () => randomInt(0, 0x100000000) / 0x100000000;
}

/**
 * 测试用：mulberry32。同一种子必须产生完全相同的序列（判据 13）。
 */
export function createSeededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 三角分布：逆变换采样，峰值在 mode。 */
export function triangular(params: TriangularParams, rng: Rng): number {
  const { min, mode, max } = params;
  if (!(min <= mode && mode <= max)) {
    throw new RangeError(`triangular: 需要 min<=mode<=max，收到 ${min}/${mode}/${max}`);
  }
  const span = max - min;
  if (span <= 0) return min;
  const split = (mode - min) / span;
  const u = rng();
  if (u < split) return min + Math.sqrt(u * span * (mode - min));
  return max - Math.sqrt((1 - u) * span * (max - mode));
}

/** Box–Muller，返回标准正态。每次消耗两个随机数。 */
function standardNormal(rng: Rng): number {
  const u1 = Math.max(rng(), Number.EPSILON);
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** 对数正态：median 即 e^mu；截断到 [clampMin, clampMax]。 */
export function logNormal(params: LogNormalParams, rng: Rng): number {
  const { median, sigma, clampMin, clampMax } = params;
  if (!(median > 0)) throw new RangeError('logNormal: median 必须为正');
  const mu = Math.log(median);
  const sampled = Math.exp(mu + sigma * standardNormal(rng));
  return Math.min(clampMax, Math.max(clampMin, sampled));
}

/** 均匀分布，端点闭合。 */
export function uniform(params: UniformParams, rng: Rng): number {
  const { min, max } = params;
  return min + rng() * (max - min);
}

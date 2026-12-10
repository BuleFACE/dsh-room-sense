import { type Clock, systemClock } from './clock.js';
import type { Segment } from './dsl.js';
import { type Rng, uniform } from './rng.js';

export interface DispatchOptions {
  readonly rng: Rng;
  readonly clock?: Clock;
  readonly typingThresholdMs?: number; // 缺省 800
  readonly retry?: { readonly maxAttempts: number; readonly baseMs: number; readonly capMs: number };
  readonly send: (payload: DispatchPayload) => Promise<void>;
  readonly typing?: (sessionKey: string, on: boolean) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type DispatchPayload =
  | { readonly kind: 'message'; readonly sessionKey: string; readonly text: string }
  | { readonly kind: 'react'; readonly sessionKey: string; readonly emoji: string };

export interface DelayParams {
  readonly base: { readonly min: number; readonly max: number }; // 250–550
  readonly perChar: { readonly min: number; readonly max: number }; // 60–110
  readonly cap: { readonly min: number; readonly max: number }; // 3500–4500
}

export const DEFAULT_DELAY: DelayParams = {
  base: { min: 250, max: 550 },
  perChar: { min: 60, max: 110 },
  cap: { min: 3_500, max: 4_500 },
};

const DEFAULT_RETRY = { maxAttempts: 2, baseMs: 1_000, capMs: 8_000 } as const;

/** 单条延迟：base + 字数 × perChar，封顶 cap；三个分量每次独立采样。 */
export function computeDelay(charCount: number, params: DelayParams, rng: Rng): number {
  const base = uniform(params.base, rng);
  const perChar = uniform(params.perChar, rng);
  const cap = uniform(params.cap, rng);
  return Math.min(base + Math.max(0, charCount) * perChar, cap);
}

function randomBetween(min: number, max: number, rng: Rng): number {
  return uniform({ min, max }, rng);
}

/**
 * 投递调度器：把解析后的 Segment 序列按延迟逐条发出去。
 *
 * - 遇到 wait 段立即停止后续投递，交给 WaitController；
 * - 空消息跳过；
 * - 发送失败重试，间隔指数退避 + 抖动，仍失败记日志继续下一条；
 * - 延迟 > 800ms 时先推 typing，发完撤回。
 */
export class Dispatcher {
  private readonly rng: Rng;
  private readonly clock: Clock;
  private readonly threshold: number;
  private readonly retry: { maxAttempts: number; baseMs: number; capMs: number };
  private readonly send: (payload: DispatchPayload) => Promise<void>;
  private readonly typing: ((sessionKey: string, on: boolean) => void) | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly delayParams: DelayParams;

  constructor(options: DispatchOptions & { readonly delayParams?: DelayParams }) {
    this.rng = options.rng;
    this.clock = options.clock ?? systemClock();
    this.threshold = options.typingThresholdMs ?? 800;
    this.retry = options.retry ?? DEFAULT_RETRY;
    this.send = options.send;
    this.typing = options.typing;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => this.clock.setTimeout(resolve, ms)));
    this.delayParams = options.delayParams ?? DEFAULT_DELAY;
  }

  async run(
    sessionKey: string,
    segments: readonly Segment[],
  ): Promise<{ readonly sent: number; readonly stoppedAtWait: boolean }> {
    let sent = 0;

    for (const segment of segments) {
      if (segment.kind === 'wait') {
        return { sent, stoppedAtWait: true };
      }

      if (segment.kind === 'pause') {
        await this.sleep(randomBetween(segment.minMs, segment.maxMs, this.rng));
        continue;
      }

      if (segment.kind === 'react') {
        await this.sendWithRetry({ kind: 'react', sessionKey, emoji: segment.emoji }, false);
        sent += 1;
        continue;
      }

      const text = segment.text;
      if (!text.trim()) continue;

      const delay = computeDelay(text.length, this.delayParams, this.rng);
      const showTyping = delay > this.threshold;
      if (showTyping) this.typing?.(sessionKey, true);
      try {
        await this.sleep(delay);
        const ok = await this.sendWithRetry({ kind: 'message', sessionKey, text }, true);
        if (ok) sent += 1;
      } finally {
        if (showTyping) this.typing?.(sessionKey, false);
      }
    }

    return { sent, stoppedAtWait: false };
  }

  /** 发送失败重试；返回是否最终成功。 */
  private async sendWithRetry(payload: DispatchPayload, retryable: boolean): Promise<boolean> {
    const max = retryable ? this.retry.maxAttempts : 0;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.send(payload);
        return true;
      } catch (err) {
        if (attempt >= max) {
          const target = payload.kind === 'message' ? payload.text.slice(0, 40) : payload.emoji;
          console.error('[dispatcher] 发送失败，跳过', { attempt, target, err });
          return false;
        }
        const backoff =
          Math.min(this.retry.baseMs * 2 ** attempt, this.retry.capMs) + randomBetween(0, 500, this.rng);
        console.warn('[dispatcher] 发送失败，重试', { attempt: attempt + 1, backoff });
        await this.sleep(backoff);
      }
    }
  }
}

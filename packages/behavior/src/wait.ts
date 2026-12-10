import { type Clock, systemClock } from './clock.js';
import type { Segment } from './dsl.js';
import { type Rng, logNormal } from './rng.js';

export interface WaitOptions {
  readonly rng: Rng;
  readonly clock?: Clock;
  /** 缺省对数正态：中位数 80s，σ 0.45，截断 45–150s。 */
  readonly defaultWait?: {
    readonly medianMs: number;
    readonly sigma: number;
    readonly clampMinMs: number;
    readonly clampMaxMs: number;
  };
  /** 等到期后投递追问；只投一次。 */
  readonly onExpire: (state: WaitState) => void | Promise<void>;
  /** 被用户新消息取消时回调，用于清理 typing 等。 */
  readonly onCancel?: (state: WaitState) => void;
}

export interface WaitState {
  readonly sessionKey: string;
  readonly orgId: string;
  readonly senderId: string;
  /** 触发等待的那条 run。 */
  readonly runId: string;
  readonly dueAt: number;
  /** 追问内容（`::(wait)` 之后的正文）。 */
  readonly followUp: readonly Segment[];
}

const DEFAULT_WAIT = {
  medianMs: 80_000,
  sigma: 0.45,
  clampMinMs: 45_000,
  clampMaxMs: 150_000,
} as const;

interface Entry {
  readonly state: WaitState;
  readonly timer: unknown;
}

/**
 * 等待控制器：管家说"先别回"，就等到期再发追问。
 *
 * - 等待期间同 sender 发来任何消息 → 取消等待，追问作废；
 * - 到期投递一次，之后不再重复；
 * - `::(wait)` 后没有正文 → 只等不问，到期静默丢弃（followUp 为空）；
 * - 同一 sender 重复 arm → 后一次覆盖前一次。
 */
export class WaitController {
  private readonly rng: Rng;
  private readonly clock: Clock;
  private readonly defaultWait: NonNullable<WaitOptions['defaultWait']>;
  private readonly onExpire: (state: WaitState) => void | Promise<void>;
  private readonly onCancel: ((state: WaitState) => void) | undefined;
  private readonly pending = new Map<string, Entry>();

  constructor(options: WaitOptions) {
    this.rng = options.rng;
    this.clock = options.clock ?? systemClock();
    this.defaultWait = options.defaultWait ?? DEFAULT_WAIT;
    this.onExpire = options.onExpire;
    this.onCancel = options.onCancel;
  }

  private keyOf(orgId: string, senderId: string): string {
    return `${orgId}\u0000${senderId}`;
  }

  /** 采样缺省等待时长（对数正态，截断）。 */
  sampleDefaultDelay(): number {
    return logNormal(
      {
        median: this.defaultWait.medianMs,
        sigma: this.defaultWait.sigma,
        clampMin: this.defaultWait.clampMinMs,
        clampMax: this.defaultWait.clampMaxMs,
      },
      this.rng,
    );
  }

  arm(state: Omit<WaitState, 'dueAt'> & { readonly delayMs?: number }): void {
    const key = this.keyOf(state.orgId, state.senderId);
    this.drop(key, true);

    const delay = state.delayMs ?? this.sampleDefaultDelay();
    const dueAt = this.clock.now() + delay;
    const full: WaitState = {
      sessionKey: state.sessionKey,
      orgId: state.orgId,
      senderId: state.senderId,
      runId: state.runId,
      dueAt,
      followUp: state.followUp,
    };

    const timer = this.clock.setTimeout(() => {
      // 先摘掉再回调：保证只投一次
      if (!this.pending.has(key)) return;
      this.pending.delete(key);
      try {
        const result = this.onExpire(full);
        if (result && typeof (result as Promise<void>).then === 'function') {
          (result as Promise<void>).catch((err) => console.error('[wait] onExpire 失败', err));
        }
      } catch (err) {
        console.error('[wait] onExpire 抛错', err);
      }
    }, delay);

    this.pending.set(key, { state: full, timer });
  }

  /** 用户发了新消息：取消该 sender 的等待。返回是否真的取消了一个等待。 */
  cancelBySender(orgId: string, senderId: string): boolean {
    return this.drop(this.keyOf(orgId, senderId), true);
  }

  has(orgId: string, senderId: string): boolean {
    return this.pending.has(this.keyOf(orgId, senderId));
  }

  private drop(key: string, notify: boolean): boolean {
    const entry = this.pending.get(key);
    if (!entry) return false;
    this.clock.clearTimeout(entry.timer);
    this.pending.delete(key);
    if (notify) this.onCancel?.(entry.state);
    return true;
  }

  dispose(): void {
    for (const key of [...this.pending.keys()]) this.drop(key, false);
  }
}

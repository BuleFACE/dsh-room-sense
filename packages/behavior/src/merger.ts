import { type Clock, systemClock } from './clock.js';
import { type Rng, triangular, uniform } from './rng.js';

/** 入站消息：网关从 Matrix 事件里抽出的事实，不含任何语义判断。 */
export interface InboundMessage {
  readonly orgId: string;
  /** Matrix MXID；跨设备同一个人要保持同一个值。 */
  readonly senderId: string;
  /** Matrix event_id；IM 重投时用它幂等。 */
  readonly messageId: string;
  readonly text: string;
  readonly receivedAt: number;
  readonly attachments?: readonly AttachmentRef[];
}

export interface AttachmentRef {
  readonly kind: 'image' | 'file';
  /** Matrix mxc:// 或平台产物链接。 */
  readonly uri: string;
  readonly name?: string;
  readonly sizeBytes?: number;
  readonly mime?: string;
}

/** 合并后的一个 turn：只传事实，不传"是否说完"的判断。 */
export interface MergedTurn {
  readonly orgId: string;
  readonly senderId: string;
  readonly sessionKey: string;
  readonly text: string;
  readonly messageIds: readonly string[];
  readonly mergedCount: number;
  /** 最后一条消息到本 turn 发出的静默时长。 */
  readonly silenceMs: number;
  readonly charCount: number;
  readonly attachments: readonly AttachmentRef[];
}

export interface MergerOptions {
  readonly rng: Rng;
  readonly clock?: Clock;
  /** 短窗 T1；缺省三角分布 600 / 750 / 1200 ms。 */
  readonly shortWindow?: { readonly min: number; readonly mode: number; readonly max: number };
  /** 硬顶；缺省 12000–18000 ms 均匀采样。 */
  readonly hardCap?: { readonly min: number; readonly max: number };
  /** 单桶上限；缺省 20，超出丢最旧并告警。 */
  readonly maxPerBucket?: number;
  /** 由上层决定 session_key 的拼法，merger 不猜。 */
  readonly resolveSessionKey: (orgId: string, senderId: string) => string;
  readonly onFlush: (turn: MergedTurn) => void | Promise<void>;
  readonly onDrop?: (info: { readonly messageId: string; readonly reason: 'bucket_overflow' }) => void;
}

interface Bucket {
  readonly orgId: string;
  readonly senderId: string;
  readonly sessionKey: string;
  readonly messages: InboundMessage[];
  readonly ids: Set<string>;
  readonly firstAt: number;
  lastAt: number;
  windowTimer: unknown;
  hardTimer: unknown;
  flushed: boolean;
}

const DEFAULT_WINDOW = { min: 600, mode: 750, max: 1200 } as const;
const DEFAULT_HARD_CAP = { min: 12_000, max: 18_000 } as const;
const DEFAULT_MAX_PER_BUCKET = 20;

/**
 * 按 (org_id, sender_id) 分桶的短窗合并器。
 *
 * - 每来一条消息重置短窗；
 * - 窗口到期即 flush，不做完整性检查；
 * - 同桶连续发送超过硬顶强制 flush；
 * - 单桶最多 20 条，超出丢最旧；
 * - 同桶严格保序，跨桶不保证。
 */
export class Merger {
  private readonly rng: Rng;
  private readonly clock: Clock;
  private readonly window: { min: number; mode: number; max: number };
  private readonly hardCap: { min: number; max: number };
  private readonly maxPerBucket: number;
  private readonly resolveSessionKey: (orgId: string, senderId: string) => string;
  private readonly onFlush: (turn: MergedTurn) => void | Promise<void>;
  private readonly onDrop: ((info: { messageId: string; reason: 'bucket_overflow' }) => void) | undefined;
  private readonly buckets = new Map<string, Bucket>();

  constructor(options: MergerOptions) {
    this.rng = options.rng;
    this.clock = options.clock ?? systemClock();
    this.window = options.shortWindow ?? DEFAULT_WINDOW;
    this.hardCap = options.hardCap ?? DEFAULT_HARD_CAP;
    this.maxPerBucket = options.maxPerBucket ?? DEFAULT_MAX_PER_BUCKET;
    this.resolveSessionKey = options.resolveSessionKey;
    this.onFlush = options.onFlush;
    this.onDrop = options.onDrop;
  }

  private keyOf(orgId: string, senderId: string): string {
    return `${orgId}\u0000${senderId}`;
  }

  /** 入队一条消息；重复 message_id 直接忽略。返回是否触发了同步 flush（当前实现为 false）。 */
  push(message: InboundMessage): boolean {
    const key = this.keyOf(message.orgId, message.senderId);
    let bucket = this.buckets.get(key);

    if (!bucket) {
      const now = message.receivedAt || this.clock.now();
      bucket = {
        orgId: message.orgId,
        senderId: message.senderId,
        sessionKey: this.resolveSessionKey(message.orgId, message.senderId),
        messages: [],
        ids: new Set(),
        firstAt: now,
        lastAt: now,
        windowTimer: null,
        hardTimer: null,
        flushed: false,
      };
      this.buckets.set(key, bucket);
      const cap = uniform(this.hardCap, this.rng);
      bucket.hardTimer = this.clock.setTimeout(() => this.flush(key), cap);
    }

    if (bucket.ids.has(message.messageId)) return false;
    bucket.ids.add(message.messageId);
    bucket.messages.push(message);
    bucket.lastAt = message.receivedAt || this.clock.now();

    while (bucket.messages.length > this.maxPerBucket) {
      const dropped = bucket.messages.shift();
      if (dropped) {
        bucket.ids.delete(dropped.messageId);
        this.onDrop?.({ messageId: dropped.messageId, reason: 'bucket_overflow' });
      }
    }

    if (bucket.windowTimer !== null) this.clock.clearTimeout(bucket.windowTimer);
    const t1 = triangular(this.window, this.rng);
    bucket.windowTimer = this.clock.setTimeout(() => this.flush(key), t1);

    return false;
  }

  /** 取出并清空一个桶；返回待投递的 turn。 */
  private take(key: string): MergedTurn | null {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.flushed) return null;
    bucket.flushed = true;
    this.buckets.delete(key);

    if (bucket.windowTimer !== null) this.clock.clearTimeout(bucket.windowTimer);
    if (bucket.hardTimer !== null) this.clock.clearTimeout(bucket.hardTimer);
    if (bucket.messages.length === 0) return null;

    const text = bucket.messages.map((m) => m.text).join('\n');
    return {
      orgId: bucket.orgId,
      senderId: bucket.senderId,
      sessionKey: bucket.sessionKey,
      text,
      messageIds: bucket.messages.map((m) => m.messageId),
      mergedCount: bucket.messages.length,
      silenceMs: Math.max(0, this.clock.now() - bucket.lastAt),
      charCount: text.length,
      attachments: bucket.messages.flatMap((m) => m.attachments ?? []),
    };
  }

  private dispatch(turn: MergedTurn): void {
    try {
      const result = this.onFlush(turn);
      if (result && typeof (result as Promise<void>).then === 'function') {
        (result as Promise<void>).catch((err) => {
          console.error('[merger] onFlush 失败', err);
        });
      }
    } catch (err) {
      console.error('[merger] onFlush 抛错', err);
    }
  }

  private flush(key: string): void {
    const turn = this.take(key);
    if (turn) this.dispatch(turn);
  }

  /** 立即冲刷所有桶（停机、取消等待时用），等所有回调完成。 */
  async flushAll(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const key of [...this.buckets.keys()]) {
      const turn = this.take(key);
      if (!turn) continue;
      pending.push(
        Promise.resolve(this.onFlush(turn))
          .then(() => undefined)
          .catch((err) => {
            console.error('[merger] flushAll 回调失败', err);
          }),
      );
    }
    await Promise.all(pending);
  }

  /** 用户撤回：从缓冲移除；已 flush 的不受影响。 */
  remove(orgId: string, senderId: string, messageId: string): boolean {
    const key = this.keyOf(orgId, senderId);
    const bucket = this.buckets.get(key);
    if (!bucket) return false;
    return this.dropFromBucket(key, bucket, messageId);
  }

  /**
   * 按 message_id 撤回，不要求调用方知道 bucket（Matrix 撤回事件只带被撤消息 id）。
   * 只影响仍在缓冲里的消息；已 flush 的返回 false。
   */
  removeMessage(orgId: string, messageId: string): boolean {
    for (const [key, bucket] of this.buckets) {
      if (bucket.orgId !== orgId) continue;
      if (this.dropFromBucket(key, bucket, messageId)) return true;
    }
    return false;
  }

  private dropFromBucket(key: string, bucket: Bucket, messageId: string): boolean {
    const idx = bucket.messages.findIndex((m) => m.messageId === messageId);
    if (idx < 0) return false;
    bucket.messages.splice(idx, 1);
    bucket.ids.delete(messageId);
    if (bucket.messages.length === 0) {
      this.clock.clearTimeout(bucket.windowTimer);
      this.clock.clearTimeout(bucket.hardTimer);
      this.buckets.delete(key);
    }
    return true;
  }

  /** 该 sender 是否还有未冲刷的消息。 */
  hasPending(orgId: string, senderId: string): boolean {
    const bucket = this.buckets.get(this.keyOf(orgId, senderId));
    return !!bucket && bucket.messages.length > 0;
  }

  dispose(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.windowTimer !== null) this.clock.clearTimeout(bucket.windowTimer);
      if (bucket.hardTimer !== null) this.clock.clearTimeout(bucket.hardTimer);
    }
    this.buckets.clear();
  }
}

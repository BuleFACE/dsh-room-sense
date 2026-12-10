import { createHash } from 'node:crypto';
import { type Clock, Dispatcher, parseDsl, type Rng, type Segment, systemClock } from '@dsh-matrix/behavior';
import type { InboundEnvelope } from './bus.js';
import { RunAggregator, type AgUiEvent, type RunDone, normalizeEvent } from './outbound.js';

/** 出站需要的 Matrix 能力，由 MatrixSender 或测试桩实现。 */
export interface OutboundTarget {
  sendMessage(input: {
    roomId: string;
    text: string;
    threadRoot?: string;
    sender?: string;
    /** 幂等事务号：同一条消息重放时给同一个值，Synapse 只落一条。 */
    txnId?: string;
  }): Promise<{ eventId: string }>;
  setTyping(roomId: string, on: boolean, sender?: string): Promise<void>;
  react(input: { roomId: string; eventId: string; emoji: string; sender?: string; txnId?: string }): Promise<void>;
}

export interface DeliverOptions {
  /**
   * 稳定投递键（对账页的 `deliveryKey`）。给了就按「键 + 段序号」派生 Matrix txnId，
   * 断线重放同一页不会重复落消息。
   */
  readonly deliveryKey?: string;
}

/** 稳定 txnId：同一 key + 序号跨进程/重启都不变。 */
export function stableTxnId(key: string, index: number): string {
  return createHash('sha256').update(`${key}#${index}`).digest('hex').slice(0, 32);
}

export interface OutboundPipelineDeps {
  readonly sender: OutboundTarget;
  readonly rng: Rng;
  readonly clock?: Clock;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

/** 单条消息上限，超出按段落切开，避免客户端折叠或服务端拒收。 */
export const MESSAGE_LIMIT = 4000;

function chunkText(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf('。', limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}

/** 把超长 message 段切成多条，其余段原样保留。 */
export function splitLongSegments(segments: readonly Segment[], limit = MESSAGE_LIMIT): Segment[] {
  const out: Segment[] = [];
  for (const segment of segments) {
    if (segment.kind !== 'message' || segment.text.length <= limit) {
      out.push(segment);
      continue;
    }
    for (const chunk of chunkText(segment.text, limit)) out.push({ kind: 'message', text: chunk });
  }
  return out;
}

export interface DeliverResult {
  readonly delivered: number;
  readonly stoppedAtWait: boolean;
  readonly hasWait: boolean;
  readonly error?: string;
}

/** 按「投递键 + 段类型 + 序号」发号，重放同一页时号码完全一致。 */
type TxnFactory = (kind: 'm' | 'r' | 'w' | 'e') => string;

function createTxnFactory(deliveryKey?: string): TxnFactory | undefined {
  if (!deliveryKey) return undefined;
  const counters = new Map<string, number>();
  return (kind) => {
    const index = counters.get(kind) ?? 0;
    counters.set(kind, index + 1);
    return stableTxnId(`${deliveryKey}:${kind}`, index);
  };
}

interface PendingWait {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly tail: readonly Segment[];
  readonly roomId: string;
  readonly threadRoot: string;
  readonly sender: string | undefined;
  readonly sourceEventId: string;
  readonly txn: TxnFactory | undefined;
}

/**
 * 出站链路：run 事件 → 聚合 → DSL → 分条投递。
 *
 * `::(wait)` 之后的正文挂起，到期再投；用户中途追问则调 `cancelWait` 撤下，
 * 由新一轮 run 接管（输入合并语义在入站侧）。
 */
export class OutboundPipeline {
  private readonly deps: OutboundPipelineDeps;
  private readonly clock: Clock;
  private readonly pending = new Map<string, PendingWait>();

  constructor(deps: OutboundPipelineDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? systemClock();
  }

  /** 撤下某会话挂起的追问段，返回是否真的撤掉了。 */
  cancelWait(sessionId: string): boolean {
    const pending = this.pending.get(sessionId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pending.delete(sessionId);
    return true;
  }

  async deliver(
    envelope: InboundEnvelope,
    events: readonly AgUiEvent[],
    options?: DeliverOptions,
  ): Promise<DeliverResult> {
    const aggregator = new RunAggregator();
    let done: RunDone | undefined;
    for (const event of events) {
      const result = aggregator.push(normalizeEvent(event as Record<string, unknown>));
      if (result.done) {
        done = result;
        break;
      }
    }
    if (!done) return { delivered: 0, stoppedAtWait: false, hasWait: false };

    const { roomId, threadRoot } = envelope.matrix;
    const sender = this.deps.sender;
    /** 以智能体身份发言：AS 自己的 sender 通常不在房里，直接发会 403。 */
    const asSender = envelope.agentLocalpart;
    const txn = createTxnFactory(options?.deliveryKey);

    if (done.error) {
      this.deps.log?.('run 失败，回执错误', { sessionId: envelope.sessionId, error: done.error });
      await sender.sendMessage({
        roomId,
        ...(threadRoot ? { threadRoot } : {}),
        ...(asSender ? { sender: asSender } : {}),
        ...(txn ? { txnId: txn('e') } : {}),
        text: `⚠️ 执行失败：${done.error}`,
      });
      return { delivered: 1, stoppedAtWait: false, hasWait: false, error: done.error };
    }

    const { segments, hasWait, warnings } = parseDsl(done.text);
    if (warnings.length > 0) this.deps.log?.('DSL 告警', { warnings });
    const chunks = splitLongSegments(segments);

    const waitIndex = chunks.findIndex((s) => s.kind === 'wait');
    const { sent, stoppedAtWait } = await this.runSegments(
      envelope.sessionId,
      roomId,
      threadRoot,
      chunks,
      envelope.matrix.eventId,
      asSender,
      txn,
    );

    if (stoppedAtWait) {
      const waitSegment = waitIndex >= 0 ? chunks[waitIndex] : undefined;
      const tail = waitIndex >= 0 ? chunks.slice(waitIndex + 1) : [];
      if (waitSegment && waitSegment.kind === 'wait' && tail.length > 0) {
        const delayMs = this.sampleWaitMs(waitSegment);
        this.armWait(
          envelope.sessionId,
          roomId,
          threadRoot,
          tail,
          delayMs,
          envelope.matrix.eventId,
          asSender,
          txn,
        );
        this.deps.log?.('进入等待', { sessionId: envelope.sessionId, delayMs, pending: tail.length });
      }
    }

    return { delivered: sent, stoppedAtWait, hasWait };
  }

  private sampleWaitMs(segment: Extract<Segment, { kind: 'wait' }>): number {
    if (segment.useDefault) {
      // 缺省等待：对数正态中位 80s、σ 0.45、截断 45–150s（契约 §3）
      const median = 80_000;
      const sigma = 0.45;
      const normal = Math.sqrt(-2 * Math.log(Math.max(1e-9, 1 - this.deps.rng()))) * Math.cos(2 * Math.PI * this.deps.rng());
      const sampled = median * Math.exp(sigma * normal);
      return Math.min(150_000, Math.max(45_000, Math.round(sampled)));
    }
    const { minMs, maxMs } = segment;
    return Math.round(minMs + (maxMs - minMs) * this.deps.rng());
  }

  private armWait(
    sessionId: string,
    roomId: string,
    threadRoot: string,
    tail: readonly Segment[],
    delayMs: number,
    sourceEventId: string,
    sender: string | undefined,
    txn: TxnFactory | undefined,
  ): void {
    this.cancelWait(sessionId);
    const timer = setTimeout(() => {
      this.pending.delete(sessionId);
      void this.runSegments(sessionId, roomId, threadRoot, tail, sourceEventId, sender, txn).catch((err: unknown) => {
        this.deps.log?.('追问投递失败', { sessionId, error: (err as Error).message });
      });
    }, delayMs);
    this.pending.set(sessionId, { timer, tail, roomId, threadRoot, sender, sourceEventId, txn });
  }

  private async runSegments(
    sessionId: string,
    roomId: string,
    threadRoot: string,
    segments: readonly Segment[],
    sourceEventId: string,
    senderLocalpart?: string,
    txn?: TxnFactory,
  ): Promise<{ sent: number; stoppedAtWait: boolean }> {
    const sender = this.deps.sender;
    const dispatcher = new Dispatcher({
      rng: this.deps.rng,
      clock: this.clock,
      ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
      send: async (payload) => {
        if (payload.kind === 'message') {
          await sender.sendMessage({
            roomId,
            text: payload.text,
            ...(threadRoot ? { threadRoot } : {}),
            ...(senderLocalpart ? { sender: senderLocalpart } : {}),
            ...(txn ? { txnId: txn('m') } : {}),
          });
        } else {
          await sender.react({
            roomId,
            eventId: sourceEventId,
            emoji: payload.emoji,
            ...(senderLocalpart ? { sender: senderLocalpart } : {}),
            ...(txn ? { txnId: txn('r') } : {}),
          });
        }
      },
      typing: (_sessionKey, on) => {
        void sender
          .setTyping(roomId, on, senderLocalpart)
          .catch(() => {});
      },
    });
    return dispatcher.run(sessionId, segments);
  }
}



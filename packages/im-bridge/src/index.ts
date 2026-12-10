import { PlatformClient, type Store } from '@dsh-matrix/gateway';
import { connect, consumerOpts, type JetStreamSubscription, type NatsConnection } from 'nats';
import { ImBridge, type C7OutboundPort, type ImBridgeDeps } from './bridge.js';

export { ImBridge, isExpired, type HandleResult, type C7OutboundPort, type ImBridgeDeps } from './bridge.js';

export interface BridgeOptions {
  readonly natsUrl: string;
  readonly stream: string;
  readonly filterSubject: string;
  readonly durableName: string;
  readonly platformUrl: string;
  readonly platformToken: string;
  /** ack 等待必须大于单轮最长执行时间。 */
  readonly ackWaitMs: number;
  readonly maxDeliver: number;
}

export interface BridgeRunnerOptions extends BridgeOptions {
  readonly store: Store;
  /** 出站模式：默认 `ndjson`；`c7` 走 catchUp 出站。 */
  readonly mode?: 'ndjson' | 'c7';
  /** c7 模式必填，透传给 ImBridge。 */
  readonly c7Outbound?: C7OutboundPort;
  readonly onRun?: (envelope: import('@dsh-matrix/gateway').InboundEnvelope, events: readonly Record<string, unknown>[]) => Promise<void>;
  readonly onExpired?: (envelope: import('@dsh-matrix/gateway').InboundEnvelope) => Promise<void>;
  readonly cancelPending?: (sessionId: string) => void;
  readonly onError?: (envelope: import('@dsh-matrix/gateway').InboundEnvelope, error: Error) => Promise<void>;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

/** 订阅 + ack 语义外壳，业务在 ImBridge。 */
export class BridgeRunner {
  private readonly options: BridgeRunnerOptions;
  private readonly bridge: ImBridge;
  private nc?: NatsConnection;
  private sub?: JetStreamSubscription;

  constructor(options: BridgeRunnerOptions) {
    this.options = options;
    const deps: ImBridgeDeps = {
      platform: new PlatformClient({
        baseUrl: options.platformUrl,
        internalToken: options.platformToken,
      }),
      store: options.store,
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.c7Outbound ? { c7Outbound: options.c7Outbound } : {}),
      ...(options.onRun ? { onRun: options.onRun } : {}),
      ...(options.onExpired ? { onExpired: options.onExpired } : {}),
      ...(options.cancelPending ? { cancelPending: options.cancelPending } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
      ...(options.log ? { log: options.log } : {}),
    };
    this.bridge = new ImBridge(deps);
  }

  async start(): Promise<void> {
    const nc = await connect({ servers: this.options.natsUrl, name: 'im-bridge', maxReconnectAttempts: -1 });
    this.nc = nc;
    const js = nc.jetstream();
    // 用 consumerOpts 构造：裸 config 绑定 durable 时 deliverTo 不会生效，
    // 服务器侧会显示 pending 但永远不推。固定 deliver_subject 让重启复用同一消费者。
    // 多副本要再加 opts.queue(...)（= deliver_group），当前单副本不设。
    const opts = consumerOpts();
    opts.durable(this.options.durableName);
    opts.ackExplicit();
    opts.manualAck();
    opts.deliverTo('dsh.im-bridge.deliver');
    opts.filterSubject(this.options.filterSubject);
    opts.ackWait(this.options.ackWaitMs);
    opts.maxDeliver(this.options.maxDeliver);

    this.sub = await js.subscribe(this.options.filterSubject, opts);
    void this.pump();
  }

  private async pump(): Promise<void> {
    const sub = this.sub;
    if (!sub) return;
    const decoder = new TextDecoder();
    for await (const msg of sub) {
      let envelope: import('@dsh-matrix/gateway').InboundEnvelope;
      try {
        envelope = JSON.parse(decoder.decode(msg.data)) as import('@dsh-matrix/gateway').InboundEnvelope;
      } catch (err) {
        this.options.log?.('信封解析失败，直接 ack 丢弃', { error: (err as Error).message });
        msg.ack();
        continue;
      }

      try {
        const result = await this.bridge.handle(envelope);
        if (result === 'busy') {
          this.options.log?.('会话忙，延迟重投', { eventId: envelope.eventId });
          msg.nak(5_000);
        } else {
          msg.ack();
        }
      } catch (err) {
        this.options.log?.('执行失败，交回重投', { eventId: envelope.eventId, error: (err as Error).message });
        msg.nak(10_000);
      }
    }
  }

  async stop(): Promise<void> {
    await this.sub?.unsubscribe();
    await this.nc?.drain();
  }
}

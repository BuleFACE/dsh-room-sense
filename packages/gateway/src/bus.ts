/**
 * 入站信封：网关 → NATS ORG_EVENTS。
 *
 * subject: `${DSH_EVENT_PREFIX}.<orgId>.business.im-inbound`
 * headers: Nats-Msg-Id = matrix.eventId（幂等）、Nats-TTL = inboundTtlSeconds
 *
 * 注意：JetStream 不允许 subject 重叠，`dsh.org.>` 只有 ORG_EVENTS 一条流。
 * 新建流必须显式 allow_msg_ttl，否则 TTL 头被忽略。
 */
export interface InboundEnvelope {
  readonly schemaVersion: '1.0';
  readonly kind: 'im.inbound';
  readonly eventId: string;
  readonly traceId: string;
  readonly orgId: string;
  /** agent 维度只在这里，不进 subject。 */
  readonly subjectRef: `agent:${string}`;
  /** 智能体的 Matrix localpart：出站代发要用它，不能用 AS 自己的 sender。 */
  readonly agentLocalpart?: string;
  readonly matrix: {
    readonly eventId: string;
    readonly roomId: string;
    readonly threadRoot: string;
    readonly senderMxid: string;
  };
  readonly sessionId: string;
  readonly userId: string;
  readonly text: string;
  readonly occurredAt: string;
  readonly deadline: string;
  readonly attachments?: readonly {
    readonly mxc: string;
    readonly name?: string;
    readonly size?: number;
    readonly mime?: string;
  }[];
}

/** 规范：subject 与信封必须由同一处构造，避免前缀漂移。 */
export function inboundSubject(prefix: string, orgId: string): string {
  return `${prefix}.${orgId}.business.im-inbound`;
}

export interface BuildEnvelopeInput {
  readonly orgId: string;
  readonly eventId: string;
  readonly traceId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly agentLocalpart?: string;
  readonly roomId: string;
  readonly threadRoot: string;
  readonly senderMxid: string;
  readonly text: string;
  readonly occurredAt: number;
  readonly ttlSeconds: number;
  readonly attachments?: readonly {
    readonly mxc: string;
    readonly name?: string;
    readonly size?: number;
    readonly mime?: string;
  }[];
}

/** 纯函数：把一次触发拼成信封。时间一律 ISO8601。 */
export function buildInboundEnvelope(input: BuildEnvelopeInput): InboundEnvelope {
  const occurredAt = new Date(input.occurredAt);
  const deadline = new Date(input.occurredAt + input.ttlSeconds * 1000);
  return {
    schemaVersion: '1.0',
    kind: 'im.inbound',
    eventId: input.eventId,
    traceId: input.traceId,
    orgId: input.orgId,
    subjectRef: `agent:${input.agentId}`,
    ...(input.agentLocalpart ? { agentLocalpart: input.agentLocalpart } : {}),
    matrix: {
      eventId: input.eventId,
      roomId: input.roomId,
      threadRoot: input.threadRoot,
      senderMxid: input.senderMxid,
    },
    sessionId: input.sessionId,
    userId: input.userId,
    text: input.text,
    occurredAt: occurredAt.toISOString(),
    deadline: deadline.toISOString(),
    ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
  };
}

export interface PublishOptions {
  readonly msgId: string;
  readonly ttlSeconds: number;
}

/** JetStream 发布的最小接口，便于测试注入。 */
export interface Publisher {
  publish(subject: string, data: Uint8Array, options: PublishOptions): Promise<void>;
  close(): Promise<void>;
}

/** NATS 头：msg id 幂等 + 单条 TTL（秒）。 */
export function publishHeaders(options: PublishOptions): Record<string, string> {
  return {
    'Nats-Msg-Id': options.msgId,
    'Nats-TTL': `${Math.max(1, Math.round(options.ttlSeconds))}s`,
  };
}

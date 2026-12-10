import { connect, headers as newHeaders, type JetStreamClient, type NatsConnection } from 'nats';
import { type Publisher, publishHeaders } from './bus.js';

export interface NatsPublisherOptions {
  readonly credentials?: { user: string; pass: string };
  readonly name?: string;
  readonly timeoutMs?: number;
}

/**
 * JetStream 发布器。
 *
 * 只做三件事：msgID 幂等、Nats-TTL 头、失败抛出交给上层。
 * 流必须已开 allow_msg_ttl，否则 TTL 头被静默忽略。
 */
export async function createNatsPublisher(
  url: string,
  options: NatsPublisherOptions = {},
): Promise<Publisher & { connection: NatsConnection }> {
  const nc = await connect({
    servers: url,
    ...options.credentials,
    name: options.name ?? 'matrix-gateway',
    maxReconnectAttempts: -1,
    reconnectTimeWait: 1000,
  });
  const js: JetStreamClient = nc.jetstream();
  const timeout = options.timeoutMs ?? 5_000;

  return {
    connection: nc,
    async publish(subject, data, opts) {
      const hdrs = newHeaders();
      for (const [key, value] of Object.entries(publishHeaders(opts))) hdrs.append(key, value);
      await js.publish(subject, data, {
        msgID: opts.msgId,
        headers: hdrs,
        timeout,
      });
    },
    async close() {
      await nc.drain();
    },
  };
}

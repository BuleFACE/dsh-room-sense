import {
  createPgStore,
  loadConfig,
  MatrixSender,
  type AgUiEvent,
  type InboundEnvelope,
  OutboundPipeline,
} from '@dsh-matrix/gateway';
import { createCryptoRng } from '@dsh-matrix/behavior';
import { BridgeRunner } from './index.js';
import { createC7OutboundAdapter } from './c7-outbound.js';

/**
 * im-bridge 独立进程装配。
 *
 * 与 gateway 进程通过 NATS 通信：gateway 只写入站信封，本进程消费后
 * 调平台 run、再把产出经 C7/DSL 分条回投到 Matrix。
 */
export async function startBridge(env: NodeJS.ProcessEnv = process.env): Promise<{ stop: () => Promise<void> }> {
  const config = loadConfig(env);
  const log = (msg: string, meta?: Record<string, unknown>): void =>
    console.log(`[im-bridge] ${msg}`, meta ? JSON.stringify(meta) : '');

  const store = await createPgStore(config.pg.url, config.pg.schema);
  const sender = new MatrixSender({
    baseUrl: config.matrix.homeserverUrl,
    asToken: config.matrix.asToken,
    serverName: config.matrix.serverName,
    senderLocalpart: config.matrix.senderLocalpart,
  });
  const pipeline = new OutboundPipeline({ sender, rng: createCryptoRng(), log });

  // 出站模式：ndjson 是回滚生命线，c7 的所有构造必须留在 c7 分支内，
  // ndjson 路径不构造客户端、不发起任何网络请求。
  const mode = config.platform.outboundMode;
  log('出站模式', { mode });
  const c7Outbound =
    mode === 'c7'
      ? createC7OutboundAdapter({
          baseUrl: config.platform.baseUrl,
          token: config.platform.c7Token,
          store,
          pipeline,
          log,
        })
      : undefined;

  const runner = new BridgeRunner({
    natsUrl: config.bus.natsUrl,
    stream: env['GW_NATS_STREAM'] ?? 'ORG_EVENTS',
    filterSubject: `${config.bus.eventPrefix}.${config.bus.orgId}.business.im-inbound`,
    durableName: env['GW_BRIDGE_DURABLE'] ?? 'matrix-im-bridge',
    platformUrl: config.platform.baseUrl,
    platformToken: config.platform.internalToken,
    ackWaitMs: Number(env['GW_BRIDGE_ACK_WAIT_MS'] ?? 600_000),
    maxDeliver: Number(env['GW_BRIDGE_MAX_DELIVER'] ?? 5),
    store,
    mode,
    ...(c7Outbound ? { c7Outbound } : {}),
    cancelPending: (sessionId: string) => {
      if (pipeline.cancelWait(sessionId)) log('撤销挂起追问', { sessionId });
    },
    onRun: async (envelope: InboundEnvelope, events: readonly Record<string, unknown>[]) => {
      const result = await pipeline.deliver(envelope, events as AgUiEvent[]);
      log('出站完成', { sessionId: envelope.sessionId, delivered: result.delivered, wait: result.stoppedAtWait });
    },
    onExpired: async (envelope: InboundEnvelope) => {
      log('信封过期', { eventId: envelope.eventId });
    },
    onError: async (envelope: InboundEnvelope, error: Error) => {
      log('执行失败', { eventId: envelope.eventId, error: error.message });
      await sender
        .sendMessage({
          roomId: envelope.matrix.roomId,
          ...(envelope.matrix.threadRoot ? { threadRoot: envelope.matrix.threadRoot } : {}),
          ...(envelope.agentLocalpart ? { sender: envelope.agentLocalpart } : {}),
          text: '⚠️ 这轮执行超时或出错了，稍后会自动重试；如果一直没回，请再发一次。',
        })
        .catch(() => {});
    },
    log,
  });

  await runner.start();
  log('已订阅', { subject: `${config.bus.eventPrefix}.${config.bus.orgId}.business.im-inbound` });

  return {
    stop: async () => {
      await runner.stop();
      await store.close();
    },
  };
}


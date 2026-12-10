import { createCryptoRng } from '@dsh-matrix/behavior';
import { createServer } from 'node:http';
import { GatewayApp } from './app.js';
import type { InboundEnvelope } from './bus.js';
import { describeConfig, loadConfig, type GatewayConfig } from './config.js';
import { createAppServiceServer } from './http.js';
import { Metrics } from './metrics.js';
import { createNatsPublisher } from './nats.js';
import { PlatformClient } from './platform.js';
import { createMatrixRoomDirectory } from './room.js';
import { createPgStore } from './store.js';

export type { GatewayConfig, AgentSpec } from './config.js';
export { loadConfig, describeConfig, loadConfig as default } from './config.js';
export type { TriggerInput, TriggerDecision } from './trigger.js';
export { evaluateTrigger, buildSessionKey } from './trigger.js';
export type { InboundEnvelope, Publisher } from './bus.js';
export { inboundSubject, buildInboundEnvelope, publishHeaders } from './bus.js';
export type { AgUiEvent, AgUiEventType, C7ClientOptions } from './outbound.js';
export { C7Stream, normalizeEvent, RunAggregator } from './outbound.js';
export type { MatrixEvent, MatrixTransaction } from './http.js';
export { createAppServiceServer } from './http.js';
export type { SessionRow, Store } from './store.js';
export { createMemoryStore, createPgStore, sessionMapKey } from './store.js';
export { PlatformClient, SessionBusyError } from './platform.js';
export { createMatrixRoomDirectory, type RoomDirectory, type RoomFacts } from './room.js';
export { ensureUser, joinRoom } from './identity.js';
export { createNatsPublisher } from './nats.js';
export { Metrics, type LabelValues } from './metrics.js';
export { MatrixSender, type MatrixSenderOptions, type SendMessageInput, type ReactInput } from './matrix.js';
export { AS_LOCALPART, assertAsLocalpart, resolveSenderMxid } from './mxid.js';
export {
  OutboundPipeline,
  splitLongSegments,
  stableTxnId,
  MESSAGE_LIMIT,
  type DeliverOptions,
  type OutboundPipelineDeps,
  type OutboundTarget,
  type DeliverResult,
} from './outbound-pipeline.js';
export {
  C7FatalError,
  OutboundReconciler,
  createC7DeltaSource,
  parseDeltaPage,
  type C7DeltaPage,
  type C7DeltaSource,
  type C7DeltaSourceOptions,
  type C7Tail,
  type CatchUpResult,
  type OutboundReconcilerDeps,
  type ReconcileHandler,
  type ReconcilePage,
} from './reconcile.js';
export { GatewayApp } from './app.js';
export {
  FILE_THRESHOLD_BYTES,
  FileDeliverer,
  FileTooLargeError,
  attachmentHint,
  composeTurnText,
  createMatrixMediaTransport,
  formatBytes,
  parseMatrixAttachments,
  type DeliverableFile,
  type FileDelivery,
  type FileTarget,
  type MediaTransport,
} from './files.js';

export interface Bootstrapped {
  readonly config: GatewayConfig;
  readonly app: GatewayApp;
  readonly close: () => Promise<void>;
}

/** 装配整条入站链路并开始监听。 */
export async function bootstrap(env: NodeJS.ProcessEnv = process.env): Promise<Bootstrapped> {
  const config = loadConfig(env);
  console.log('[gateway] 启动', JSON.stringify(describeConfig(config)));

  const store = await createPgStore(config.pg.url, config.pg.schema);
  const publisher = await createNatsPublisher(config.bus.natsUrl, { name: 'matrix-gateway' });
  const platform = new PlatformClient({
    baseUrl: config.platform.baseUrl,
    internalToken: config.platform.internalToken,
  });
  const metrics = new Metrics();
  const roomDirectory = createMatrixRoomDirectory({
    baseUrl: config.matrix.homeserverUrl,
    asToken: config.matrix.asToken,
    log: (msg, meta) => console.log(`[gateway] ${msg}`, meta ? JSON.stringify(meta) : ''),
  });

  const app = new GatewayApp({
    config,
    store,
    publisher,
    platform,
    roomDirectory,
    rng: createCryptoRng(),
    log: (msg, meta) => console.log(`[gateway] ${msg}`, meta ? JSON.stringify(meta) : ''),
    metrics,
  });

  // /metrics 单独一个端口，不污染 AS 事务入口
  const metricsServer = createServer((req, res) => {
    if (req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(metrics.render());
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const metricsPort = Number(env['GW_METRICS_PORT'] ?? 9001);
  await new Promise<void>((resolve) => metricsServer.listen(metricsPort, '0.0.0.0', () => resolve()));
  console.log(`[gateway] 指标监听 :${metricsPort}/metrics`);

  const server = createAppServiceServer({
    host: config.http.host,
    port: config.http.port,
    hsToken: config.matrix.hsToken,
    onTransaction: (txnId, events) => app.handleTransaction(txnId, events),
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.http.port, config.http.host, () => resolve());
  });
  console.log(`[gateway] 事务入口监听 ${config.http.host}:${config.http.port}`);

  return {
    config,
    app,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
      await app.close();
      await publisher.close();
      await store.close();
    },
  };
}

export type { InboundEnvelope as InboundEnvelopeType };

export {
  C7SessionMissingError,
  createC7SnapshotClient,
  type C7Snapshot,
  type C7SnapshotClient,
  type C7SnapshotClientOptions,
} from './c7-snapshot.js';
export { C7RunSplitter, type C7RunDone, type SplitterCtx } from './c7-runs.js';

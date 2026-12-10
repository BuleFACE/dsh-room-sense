/**
 * C7 catch-up 投递适配器（MG-06-I4）。
 *
 * 把已合入的能力接成一条链：
 *   snapshot 基线（I2）→ OutboundReconciler 分页对账（reconcile）→
 *   C7RunSplitter 跨页 / 一页多 run 切分（I3）→ OutboundPipeline.deliver 唯一出口。
 *
 * 本层只做编排：游标推进、分页、幂等键、DSL 解析 / 长文切分 / 等待一律复用既有组件，
 * 不在此重复实现。handler 抛错不吞：原样交回 reconciler，游标停在原处。
 */
import {
  C7RunSplitter,
  createC7DeltaSource,
  createC7SnapshotClient,
  OutboundPipeline,
  OutboundReconciler,
  type AgUiEvent,
  type C7DeltaSource,
  type C7SnapshotClient,
  type InboundEnvelope,
  type ReconcilePage,
  type Store,
} from '@dsh-matrix/gateway';

/** 适配器依赖；snapshot/source 可注入假实现用于测试。 */
export interface C7OutboundDeps {
  readonly store: Pick<Store, 'getCursor' | 'setCursor'>;
  readonly snapshot: C7SnapshotClient;
  readonly source: C7DeltaSource;
  readonly pipeline: OutboundPipeline;
  /** 一轮 drained=false 时同轮最多再拉几轮；默认 3。 */
  readonly maxRounds?: number;
  /** 透传给 reconciler：单轮页数上限，防坏数据卡死。 */
  readonly maxPages?: number;
  /** 透传给 reconciler：每页拉取上限。 */
  readonly pageLimit?: number;
  /** 游标失效钩子，透传给 reconciler 记审计。 */
  readonly onResync?: (sessionId: string, cursor: number) => Promise<void> | void;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

/** catchUp（最多 maxRounds 轮）的汇总。 */
export interface C7CatchUpSummary {
  readonly sessionId: string;
  /** 首轮起始游标。 */
  readonly from: number;
  /** 最终提交水位。 */
  readonly cursor: number;
  /** 实际拉了几轮。 */
  readonly rounds: number;
  /** 累计页数。 */
  readonly pages: number;
  /** 累计事件数。 */
  readonly events: number;
  /** 实际投出的 run 成品数。 */
  readonly runs: number;
  readonly resyncRequired: boolean;
  /** false 表示达到轮次上限仍有积压，留待下一轮触发补齐。 */
  readonly drained: boolean;
}

/** 生产装配用：从 C7 客户端配置构造适配器；测试可直接 new 并注入假 snapshot/source。 */
export interface C7OutboundConfig extends Omit<C7OutboundDeps, 'snapshot' | 'source'> {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
  readonly limit?: number;
}

export function createC7OutboundAdapter(config: C7OutboundConfig): C7OutboundAdapter {
  const { baseUrl, token, fetch: fetchImpl, limit, ...deps } = config;
  return new C7OutboundAdapter({
    ...deps,
    snapshot: createC7SnapshotClient({ baseUrl, token, ...(fetchImpl ? { fetch: fetchImpl } : {}) }),
    source: createC7DeltaSource({
      baseUrl,
      token,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      ...(limit !== undefined ? { limit } : {}),
    }),
  });
}

export class C7OutboundAdapter {
  private readonly deps: C7OutboundDeps;
  private readonly splitters = new Map<string, C7RunSplitter>();

  constructor(deps: C7OutboundDeps) {
    this.deps = deps;
  }

  /**
   * 首切 C7 时落基线：仅当本地游标为 0 才读 snapshot；snapshot.cursor > 0 才写回，
   * 禁止把历史重放到 Matrix。404（会话不存在）/401/403 原样抛给上层，不重试、不吞。
   */
  async ensureBaseline(sessionId: string): Promise<void> {
    const cursor = await this.deps.store.getCursor(sessionId);
    if (cursor > 0) return;
    const snapshot = await this.deps.snapshot.fetch(sessionId);
    if (snapshot.cursor > 0) {
      await this.deps.store.setCursor(sessionId, snapshot.cursor);
    }
  }

  /**
   * turn 之后从游标补齐 C7 事件并投递。一轮 drained=false 则继续拉，最多 maxRounds 轮；
   * 超限仍未排空时 drained=false 返回，不无限循环。
   */
  async catchUp(envelope: InboundEnvelope, sessionId: string): Promise<C7CatchUpSummary> {
    let runs = 0;
    const reconciler = new OutboundReconciler({
      store: this.deps.store,
      source: this.deps.source,
      onPage: async (page) => {
        runs += await this.dispatch(envelope, page);
      },
      ...(this.deps.maxPages !== undefined ? { maxPages: this.deps.maxPages } : {}),
      ...(this.deps.pageLimit !== undefined ? { pageLimit: this.deps.pageLimit } : {}),
      ...(this.deps.onResync ? { onResync: this.deps.onResync } : {}),
      ...(this.deps.log ? { log: this.deps.log } : {}),
    });

    const maxRounds = this.deps.maxRounds ?? 3;
    let rounds = 0;
    let pages = 0;
    let events = 0;
    let resyncRequired = false;
    let drained = true;
    let from = 0;
    let cursor = 0;

    while (rounds < maxRounds) {
      rounds += 1;
      const result = await reconciler.catchUp(sessionId);
      if (rounds === 1) from = result.from;
      cursor = result.cursor;
      pages += result.pages;
      events += result.events;
      resyncRequired ||= result.resyncRequired;

      if (result.drained) {
        drained = true;
        break;
      }
      drained = false;
    }

    return { sessionId, from, cursor, rounds, pages, events, runs, resyncRequired, drained };
  }

  /** 会话被丢弃 / 重开时清掉跨页累积状态。 */
  reset(sessionId: string): void {
    this.splitters.get(sessionId)?.reset();
  }

  private splitterFor(sessionId: string): C7RunSplitter {
    let splitter = this.splitters.get(sessionId);
    if (!splitter) {
      splitter = new C7RunSplitter();
      this.splitters.set(sessionId, splitter);
    }
    return splitter;
  }

  /**
   * 一页事件进切分器；每个收尾 run 用「单个终态事件」交管线投递。
   * 跨页文本已由切分器聚合进 run.text；deliveryKey 取收尾页键，保证同页重放 txnId 不变。
   */
  private async dispatch(envelope: InboundEnvelope, page: ReconcilePage): Promise<number> {
    const done = this.splitterFor(page.sessionId).push(page.events, {
      deliveryKey: page.deliveryKey,
      cursor: page.cursor,
    });
    for (const run of done) {
      const events: AgUiEvent[] = run.error
        ? [{ type: 'RUN_ERROR', message: run.error, runId: run.runId }]
        : [{ type: 'RUN_FINISHED', text: run.text, runId: run.runId }];
      await this.deps.pipeline.deliver(envelope, events, { deliveryKey: run.deliveryKey });
    }
    return done.length;
  }
}

/**
 * C7 断线对账：把「AG-UI 投影游标」持久化，进程重启后从游标续传。
 *
 * 平台接口（docs/01 §3）：
 *   GET /v1/sessions/:sid/agui/events?afterCursor=<n>&limit=<n>
 *     → { events, cursor, hasMore, resyncRequired }
 *   GET /v1/sessions/:sid/agui/stream   SSE，帧 id 即投递游标（Last-Event-ID 续传）
 *
 * 语义：
 * - 游标只前进：每页交给 handler 成功后才写 `outbound_cursor`；handler 失败不提交，
 *   下轮从同一页重来。
 * - 不丢：拉取永远从「已提交游标」开始，停机期间的积压由 catchUp 逐页补齐。
 * - 不重：每页带稳定的 `deliveryKey`（`c7:<sessionId>:<cursor>`）与页内序号，
 *   下游据此派生 Matrix `txnId`；重放同一页时 Synapse 按 txnId 去重。
 * - `resyncRequired`（游标超出平台保留窗口）：不能装作无事发生，交由 onResync
 *   记审计后再采用服务端水位，并在结果里显式标记。
 */
import { type AgUiEvent, C7Stream, type C7ClientOptions, normalizeEvent } from './outbound.js';
import type { Store } from './store.js';

export interface C7DeltaPage {
  readonly events: readonly AgUiEvent[];
  /** 本页水位：下一次 afterCursor。 */
  readonly cursor: number;
  readonly hasMore: boolean;
  /** 平台说游标已失效（太旧 / 投影重置），events 可能为空，cursor 是当前水位。 */
  readonly resyncRequired: boolean;
}

export interface C7DeltaSource {
  read(sessionId: string, afterCursor: number, limit?: number): Promise<C7DeltaPage>;
}

/** 认证/授权失败不重试：重试只会把 401 刷成告警风暴。 */
export class C7FatalError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'C7FatalError';
  }
}

export interface C7DeltaSourceOptions extends C7ClientOptions {
  /** 每次拉取的页大小上限，交给平台裁剪。 */
  readonly limit?: number;
}

/** 真实 HTTP 增量源：只读、fail-closed，响应结构不合法直接抛错（不推进游标）。 */
export function createC7DeltaSource(options: C7DeltaSourceOptions): C7DeltaSource {
  const baseUrl = options.baseUrl.replace(/\/$/, '');
  const doFetch = options.fetch ?? fetch;
  return {
    async read(sessionId, afterCursor, limit) {
      const url =
        `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/agui/events` +
        `?afterCursor=${encodeURIComponent(String(afterCursor))}` +
        (limit !== undefined ? `&limit=${encodeURIComponent(String(limit))}` : '');
      const res = await doFetch(url, {
        headers: { 'X-Internal-Token': options.token, Accept: 'application/json' },
      });
      if (res.status === 401 || res.status === 403) {
        throw new C7FatalError(res.status, `C7 events ${res.status}：令牌或会话授权不通过`);
      }
      if (!res.ok) throw new Error(`C7 events ${res.status}`);
      const body = (await res.json()) as Record<string, unknown>;
      return parseDeltaPage(sessionId, body);
    },
  };
}

/** 校验并规范化一页；缺字段、类型不对都视为坏响应。 */
export function parseDeltaPage(sessionId: string, body: Record<string, unknown>): C7DeltaPage {
  const events = body['events'];
  const cursor = body['cursor'];
  if (!Array.isArray(events)) throw new Error(`C7 delta 缺 events：${sessionId}`);
  if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) {
    throw new Error(`C7 delta 游标非法：${sessionId} ${String(cursor)}`);
  }
  return {
    events: events.map((raw) => normalizeEvent(raw as Record<string, unknown>)),
    cursor,
    hasMore: body['hasMore'] === true,
    resyncRequired: body['resyncRequired'] === true,
  };
}

export interface ReconcilePage {
  readonly sessionId: string;
  /** 本页起点（已提交游标）。 */
  readonly afterCursor: number;
  /** 本页水位，也是幂等键的一部分。 */
  readonly cursor: number;
  readonly events: readonly AgUiEvent[];
  /** 稳定投递键：同一页重放时不变。 */
  readonly deliveryKey: string;
}

export type ReconcileHandler = (page: ReconcilePage) => Promise<void>;

export interface OutboundReconcilerDeps {
  readonly store: Pick<Store, 'getCursor' | 'setCursor'>;
  readonly source: C7DeltaSource;
  /** 一页完整交给下游；抛错则游标不前进。 */
  readonly onPage: ReconcileHandler;
  /** 开 SSE 尾巴用；缺省时 tail() 不可用。 */
  readonly c7?: C7ClientOptions;
  readonly pageLimit?: number;
  /** 单次 catchUp 最多拉几页，防坏数据把循环卡死；未拉完则 drained=false。 */
  readonly maxPages?: number;
  /** 游标失效（平台保留窗口外）时的钩子，用于记审计。 */
  readonly onResync?: (sessionId: string, cursor: number) => Promise<void> | void;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

export interface CatchUpResult {
  readonly sessionId: string;
  readonly from: number;
  readonly cursor: number;
  readonly pages: number;
  readonly events: number;
  readonly resyncRequired: boolean;
  /** false 表示达到 maxPages 上限，还有积压。 */
  readonly drained: boolean;
}

export interface C7Tail {
  readonly sessionId: string;
  /** 内存里已见到的最新游标。 */
  cursor(): number;
  /** 等游标落库。 */
  flush(): Promise<void>;
  close(): Promise<void>;
}

/**
 * 把 SSE 帧 id 攒成游标写回。同一 tick 内的多帧合并成一次写；
 * flush 会先把待写水位落库再返回。
 */
class CursorCheckpoint {
  private latest: number;
  private chain: Promise<void> = Promise.resolve();
  private scheduled = false;
  private readonly store: Pick<Store, 'setCursor'>;
  private readonly sessionId: string;
  private readonly log: ((msg: string, meta?: Record<string, unknown>) => void) | undefined;

  constructor(
    store: Pick<Store, 'setCursor'>,
    sessionId: string,
    from: number,
    log?: (msg: string, meta?: Record<string, unknown>) => void,
  ) {
    this.store = store;
    this.sessionId = sessionId;
    this.latest = from;
    this.log = log;
  }

  set(cursor: number): void {
    if (!Number.isSafeInteger(cursor) || cursor <= this.latest) return;
    this.latest = cursor;
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.persist(this.latest);
    });
  }

  current(): number {
    return this.latest;
  }

  private persist(target: number): void {
    this.chain = this.chain.then(async () => {
      await this.store.setCursor(this.sessionId, target);
    }).catch((err: unknown) => {
      this.log?.('游标落库失败', { sessionId: this.sessionId, cursor: target, error: (err as Error).message });
    });
  }

  async flush(): Promise<void> {
    // 先让排队的微任务把 latest 提交到 chain，再等 chain 落库。
    await Promise.resolve();
    await this.chain;
  }
}

export class OutboundReconciler {
  private readonly deps: OutboundReconcilerDeps;
  private readonly inflight = new Map<string, Promise<CatchUpResult>>();

  constructor(deps: OutboundReconcilerDeps) {
    this.deps = deps;
  }

  /** 同一会话并发调用合并成一次，避免两路同时推进游标。 */
  async catchUp(sessionId: string): Promise<CatchUpResult> {
    const running = this.inflight.get(sessionId);
    if (running) return running;
    const task = this.runCatchUp(sessionId).finally(() => {
      this.inflight.delete(sessionId);
    });
    this.inflight.set(sessionId, task);
    return task;
  }

  private async runCatchUp(sessionId: string): Promise<CatchUpResult> {
    const from = await this.deps.store.getCursor(sessionId);
    const maxPages = this.deps.maxPages ?? 200;
    let cursor = from;
    let pages = 0;
    let events = 0;
    let resyncRequired = false;
    let drained = true;

    for (;;) {
      const page = await this.deps.source.read(sessionId, cursor, this.deps.pageLimit);
      if (!Number.isSafeInteger(page.cursor) || page.cursor < cursor) {
        throw new Error(`C7 游标回退：${sessionId} ${cursor} → ${page.cursor}`);
      }

      if (page.resyncRequired) {
        resyncRequired = true;
        this.deps.log?.('C7 游标失效，采用服务端水位', { sessionId, cursor: page.cursor });
        await this.deps.onResync?.(sessionId, page.cursor);
      }

      if (page.events.length > 0) {
        await this.deps.onPage({
          sessionId,
          afterCursor: cursor,
          cursor: page.cursor,
          events: page.events,
          deliveryKey: `c7:${sessionId}:${page.cursor}`,
        });
        events += page.events.length;
      }

      // handler 成功后才提交水位；失败时整个 catchUp 抛出，游标停在上一页。
      if (page.cursor > cursor) await this.deps.store.setCursor(sessionId, page.cursor);
      cursor = page.cursor;
      pages += 1;

      if (!page.hasMore) break;
      if (pages >= maxPages) {
        drained = false;
        this.deps.log?.('对账单次页数达到上限，留待下一轮', { sessionId, pages });
        break;
      }
    }

    return { sessionId, from, cursor, pages, events, resyncRequired, drained };
  }

  /**
   * 先补积压，再挂 SSE 尾巴。帧 id 即游标，逐帧攒批落库；
   * 重启后 tail 用已提交游标作 Last-Event-ID，平台只补之后的帧。
   */
  async tail(sessionId: string, onEvent: (event: AgUiEvent) => void): Promise<C7Tail> {
    if (!this.deps.c7) throw new Error('tail 需要 C7 客户端配置');
    await this.catchUp(sessionId);
    const from = await this.deps.store.getCursor(sessionId);
    const checkpoint = new CursorCheckpoint(this.deps.store, sessionId, from, this.deps.log);

    const stream = new C7Stream(
      this.deps.c7,
      sessionId,
      (event) => onEvent(event),
      {
        ...(from > 0 ? { lastEventId: String(from) } : {}),
        onCursor: (id) => {
          const cursor = Number(id);
          if (Number.isSafeInteger(cursor)) checkpoint.set(cursor);
        },
      },
    );

    return {
      sessionId,
      cursor: () => checkpoint.current(),
      flush: () => checkpoint.flush(),
      close: async () => {
        stream.close();
        await checkpoint.flush();
      },
    };
  }
}

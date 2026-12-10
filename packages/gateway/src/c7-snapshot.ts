/**
 * C7 snapshot 基线客户端：首次切 C7 时取当前投递游标做基线，禁止重放历史。
 *
 * 平台接口（docs/07 §4.1，已按测试机 platform-core 源码实读）：
 *   GET {baseUrl}/v1/sessions/{sessionId}/agui/snapshot
 *   头：X-Internal-Token: <token>
 *   200 → { sessionId, cursor, canonicalSequence, resyncRequired, state }
 *
 * 语义：
 * - `cursor`：AG-UI 投影投递游标，单调递增的非负安全整数；0 表示还没有投影事件。
 * - `canonicalSequence`：最近连续 canonical 序号，-1 表示没有事件。
 * - `resyncRequired`：true 表示游标已失效。
 * - `state.runStatus`：会话运行状态（'running' / 'cancelled' 等）。
 *
 * 失败口径（fail-closed，宁可失败也不拿错基线）：
 * - 401/403：复用 reconcile.ts 的 `C7FatalError`，不重试。
 * - 404：会话在平台侧不存在（平台重启后旧会话需重开），抛独立可识别的
 *   `C7SessionMissingError`；404 不算坏响应，供上层决定重开会话。
 * - 其它非 2xx、缺 `cursor`、`cursor` 非安全整数或为负，一律抛错，不返回游标。
 */
import { type C7ClientOptions } from './outbound.js';
import { C7FatalError } from './reconcile.js';

/** 会话在平台侧不存在（404）：上层据此重开会话，而不是当作链路故障重试。 */
export class C7SessionMissingError extends Error {
  constructor(
    readonly sessionId: string,
    message: string,
  ) {
    super(message);
    this.name = 'C7SessionMissingError';
  }
}

export interface C7Snapshot {
  readonly sessionId: string;
  /** AG-UI 投影投递游标；0 表示尚无投影事件。 */
  readonly cursor: number;
  /** 最近连续 canonical 序号；-1 表示没有事件。 */
  readonly canonicalSequence: number;
  /** 游标已失效（投影重置 / 超出保留窗口）。 */
  readonly resyncRequired: boolean;
  /** 会话状态对象原样保留。 */
  readonly state: Record<string, unknown>;
  /** state.runStatus，缺失或非字符串时为 undefined。 */
  readonly runStatus: string | undefined;
}

export interface C7SnapshotClient {
  /** 取当前会话 snapshot 基线；坏响应/鉴权失败直接抛错。 */
  fetch(sessionId: string): Promise<C7Snapshot>;
}

/** 注入式 fetch 配置：沿用 C7ClientOptions（baseUrl/token/fetch）。 */
export interface C7SnapshotClientOptions extends C7ClientOptions {}

/** 真实 HTTP snapshot 客户端：只读、fail-closed，响应结构不合法直接抛错。 */
export function createC7SnapshotClient(options: C7SnapshotClientOptions): C7SnapshotClient {
  const baseUrl = options.baseUrl.replace(/\/$/, '');
  const doFetch = options.fetch ?? fetch;
  return {
    async fetch(sessionId) {
      const url = `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/agui/snapshot`;
      const res = await doFetch(url, {
        headers: { 'X-Internal-Token': options.token, Accept: 'application/json' },
      });
      if (res.status === 401 || res.status === 403) {
        throw new C7FatalError(res.status, `C7 snapshot ${res.status}：令牌或会话授权不通过`);
      }
      if (res.status === 404) {
        throw new C7SessionMissingError(sessionId, `C7 snapshot 会话不存在：${sessionId}`);
      }
      if (!res.ok) throw new Error(`C7 snapshot ${res.status}`);
      const body = (await res.json()) as Record<string, unknown>;
      return parseSnapshot(sessionId, body);
    },
  };
}

/** 校验并规范化 snapshot；缺字段、类型不对都视为坏响应，不返回游标。 */
export function parseSnapshot(sessionId: string, body: Record<string, unknown>): C7Snapshot {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(`C7 snapshot 响应结构非法：${sessionId}`);
  }

  const cursor = body['cursor'];
  if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) {
    throw new Error(`C7 snapshot 游标非法：${sessionId} ${String(cursor)}`);
  }

  let canonicalSequence = -1;
  const rawSequence = body['canonicalSequence'];
  if (rawSequence !== undefined) {
    if (typeof rawSequence !== 'number' || !Number.isSafeInteger(rawSequence) || rawSequence < -1) {
      throw new Error(`C7 snapshot canonicalSequence 非法：${sessionId} ${String(rawSequence)}`);
    }
    canonicalSequence = rawSequence;
  }

  let resyncRequired = false;
  const rawResync = body['resyncRequired'];
  if (rawResync !== undefined) {
    if (typeof rawResync !== 'boolean') {
      throw new Error(`C7 snapshot resyncRequired 非法：${sessionId} ${String(rawResync)}`);
    }
    resyncRequired = rawResync;
  }

  let state: Record<string, unknown> = {};
  let runStatus: string | undefined;
  const rawState = body['state'];
  if (rawState !== undefined) {
    if (rawState === null || typeof rawState !== 'object' || Array.isArray(rawState)) {
      throw new Error(`C7 snapshot state 非法：${sessionId}`);
    }
    state = rawState as Record<string, unknown>;
    const rawStatus = state['runStatus'];
    if (rawStatus !== undefined && rawStatus !== null) {
      if (typeof rawStatus !== 'string') {
        throw new Error(`C7 snapshot runStatus 非法：${sessionId} ${String(rawStatus)}`);
      }
      runStatus = rawStatus;
    }
  }

  return { sessionId, cursor, canonicalSequence, resyncRequired, state, runStatus };
}

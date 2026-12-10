import { normalizeEvent, RunAggregator, type AgUiEvent, type RunDone } from './outbound.js';

/**
 * 一页事件的投递上下文。
 * `deliveryKey` 形如 `c7:<sessionId>:<cursor>`，下游用它派生稳定 Matrix txnId 做幂等；
 * `cursor` 是本页事件水位。
 */
export interface SplitterCtx {
  readonly deliveryKey: string;
  readonly cursor: number;
}

/**
 * 已收尾 run 的成品：`RunAggregator` 的聚合结果 + 它收尾所在页的投递上下文。
 * 跨页累积的文本只在 `RUN_FINISHED` / `RUN_ERROR` 这一页交出一次。
 */
export interface C7RunDone extends RunDone {
  /** 收尾所在页的稳定投递键（幂等派生用）。 */
  readonly deliveryKey: string;
  /** 收尾所在页的游标水位。 */
  readonly cursor: number;
}

/**
 * 有状态跨页 run 切分器。
 *
 * C7 catchUp 按页返回事件：一个 run 可能跨多页，一页里也可能有多个 run。
 * 本切分器为每个 run 保留一个 `RunAggregator` 实例，跨多次 `push` 累积文本，
 * 到 `RUN_FINISHED` / `RUN_ERROR` 才把成品交出去。事件名映射、文本拼接一律复用
 * `outbound.ts` 的 `normalizeEvent` / `RunAggregator`，不在此重复实现。
 *
 * 事件流在同一时刻只有一个打开的 run；新的 `RUN_STARTED` 表示上一个 run 已结束、
 * 下一个 run 开始。续页从 run 中间开始（缺 `RUN_STARTED`）时，字符进入当前 run，
 * 不新建空 run、不丢字。
 */
export class C7RunSplitter {
  private current: RunAggregator | null = null;

  /**
   * 收一页事件，返回本页完整收尾的 run 列表（0 个或多个，按事件出现顺序）。
   * 未收尾的 run 留在内部状态里，等后续页的事件继续累积。
   */
  push(events: readonly AgUiEvent[], ctx: SplitterCtx): C7RunDone[] {
    const done: C7RunDone[] = [];
    for (const raw of events) {
      const event = normalizeEvent(raw as Record<string, unknown>);

      if (event.type === 'RUN_STARTED') {
        // 新 run 开新聚合器；旧实例随之丢弃（流式乱序/未收尾属异常输入）。
        this.current = new RunAggregator();
      } else if (!this.current) {
        // 续页从 run 中间开始：懒建聚合器承接字符，不补一个空 run。
        this.current = new RunAggregator();
      }

      const result = this.current.push(event);
      if (result.done) {
        done.push({ ...result, deliveryKey: ctx.deliveryKey, cursor: ctx.cursor });
        this.current = null;
      }
    }
    return done;
  }

  /** 尚未收尾的 run 数（当前打开且已见到 `RUN_STARTED` 的 run）。 */
  pending(): number {
    return this.current && this.current.hasStarted() ? 1 : 0;
  }

  /** 会话被丢弃 / 重开时清空全部累积状态。 */
  reset(): void {
    this.current = null;
  }
}

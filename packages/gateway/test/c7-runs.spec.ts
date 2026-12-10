import { describe, expect, it } from 'vitest';
import type { AgUiEvent } from '../src/outbound.js';
import { C7RunSplitter, type SplitterCtx } from '../src/c7-runs.js';

function page(deliveryKey: string, cursor: number): SplitterCtx {
  return { deliveryKey, cursor };
}

const p1 = page('c7:s1:10', 10);
const p2 = page('c7:s1:20', 20);
const p3 = page('c7:s1:30', 30);

describe('C7RunSplitter', () => {
  it('场景 1：一个 run 跨 3 页，文字跨页拼接完整不丢字，只在最后一页吐一次', () => {
    const splitter = new C7RunSplitter();

    const first = splitter.push(
      [
        { type: 'RUN_STARTED', runId: 'r1' },
        { type: 'TEXT_MESSAGE_CONTENT', delta: '你' },
        { type: 'TEXT_MESSAGE_CONTENT', delta: '好' },
      ],
      p1,
    );
    expect(first).toEqual([]);
    expect(splitter.pending()).toBe(1);

    const second = splitter.push(
      [
        { type: 'TEXT_MESSAGE_CONTENT', delta: '呀' },
        { type: 'TEXT_MESSAGE_CONTENT', delta: '，' },
      ],
      p2,
    );
    expect(second).toEqual([]);
    expect(splitter.pending()).toBe(1);

    const third = splitter.push(
      [
        { type: 'TEXT_MESSAGE_CONTENT', delta: '世界' },
        { type: 'RUN_FINISHED', runId: 'r1' },
      ],
      p3,
    );

    expect(third).toHaveLength(1);
    expect(third[0]).toEqual({
      done: true,
      text: '你好呀，世界',
      runId: 'r1',
      deliveryKey: 'c7:s1:30',
      cursor: 30,
    });
    expect(splitter.pending()).toBe(0);
  });

  it('场景 2：一页里 2 个 run，返回 2 份成品且顺序正确', () => {
    const splitter = new C7RunSplitter();

    const events: AgUiEvent[] = [
      { type: 'RUN_STARTED', runId: 'r1' },
      { type: 'TEXT_MESSAGE_CONTENT', delta: '第一' },
      { type: 'RUN_FINISHED', runId: 'r1' },
      { type: 'RUN_STARTED', runId: 'r2' },
      { type: 'TEXT_MESSAGE_CONTENT', delta: '第二' },
      { type: 'RUN_FINISHED', runId: 'r2' },
    ];
    const done = splitter.push(events, p1);

    expect(done).toHaveLength(2);
    expect(done[0]).toMatchObject({ runId: 'r1', text: '第一' });
    expect(done[1]).toMatchObject({ runId: 'r2', text: '第二' });
    for (const item of done) {
      expect(item.deliveryKey).toBe('c7:s1:10');
      expect(item.cursor).toBe(10);
    }
    expect(splitter.pending()).toBe(0);
  });

  it('场景 3：RUN_ERROR 之后同页/下一页继续新 run，错误不被吞、新 run 正常收尾', () => {
    const splitter = new C7RunSplitter();

    // 同页：错误 run 收口后立刻开下一个 run
    const firstPage = splitter.push(
      [
        { type: 'RUN_STARTED', runId: 'e1' },
        { type: 'TEXT_MESSAGE_CONTENT', delta: '半句' },
        { type: 'RUN_ERROR', message: 'boom', runId: 'e1' },
        { type: 'RUN_STARTED', runId: 'g2' },
        { type: 'TEXT_MESSAGE_CONTENT', delta: 'ok' },
      ],
      p1,
    );

    expect(firstPage).toHaveLength(1);
    expect(firstPage[0]).toEqual({
      done: true,
      text: '半句',
      runId: 'e1',
      error: 'boom',
      deliveryKey: 'c7:s1:10',
      cursor: 10,
    });
    expect(splitter.pending()).toBe(1);

    // 下一页：新 run 正常 FINISHED
    const secondPage = splitter.push([{ type: 'RUN_FINISHED', runId: 'g2' }], p2);

    expect(secondPage).toHaveLength(1);
    expect(secondPage[0]).toEqual({
      done: true,
      text: 'ok',
      runId: 'g2',
      error: undefined,
      deliveryKey: 'c7:s1:20',
      cursor: 20,
    });
    expect(splitter.pending()).toBe(0);
  });

  it('场景 4：续页没有 RUN_STARTED（页从 run 中间开始），字符进当前 run，不新建空 run、不丢字', () => {
    const splitter = new C7RunSplitter();

    const first = splitter.push(
      [
        { type: 'RUN_STARTED', runId: 'r9' },
        { type: 'TEXT_MESSAGE_CONTENT', delta: '前半' },
      ],
      p1,
    );
    expect(first).toEqual([]);
    expect(splitter.pending()).toBe(1);

    // 续页直接是 delta，没有 RUN_STARTED
    const second = splitter.push(
      [
        { type: 'TEXT_MESSAGE_CONTENT', delta: '后半' },
        { type: 'RUN_FINISHED', runId: 'r9' },
      ],
      p2,
    );

    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ runId: 'r9', text: '前半后半' });
    expect(splitter.pending()).toBe(0);
  });

  it('reset 清空累积状态，重开后不带上一轮文本', () => {
    const splitter = new C7RunSplitter();
    splitter.push(
      [
        { type: 'RUN_STARTED', runId: 'old' },
        { type: 'TEXT_MESSAGE_CONTENT', delta: '残留' },
      ],
      p1,
    );
    expect(splitter.pending()).toBe(1);

    splitter.reset();
    expect(splitter.pending()).toBe(0);

    const done = splitter.push(
      [
        { type: 'RUN_STARTED', runId: 'new' },
        { type: 'TEXT_MESSAGE_CONTENT', delta: '干净' },
        { type: 'RUN_FINISHED', runId: 'new' },
      ],
      p2,
    );
    expect(done[0]).toMatchObject({ text: '干净', runId: 'new' });
  });

  it('复用 normalizeEvent：引擎原生小写事件经映射后进当前 run', () => {
    const splitter = new C7RunSplitter();
    const rawEvents = [
      { type: 'session.opened', runId: 'x' },
      { type: 'stream.delta', text: '原生增量' },
      { type: 'stream.done', text: '' },
    ] satisfies Record<string, unknown>[];
    const done = splitter.push(rawEvents as unknown as AgUiEvent[], p1);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ text: '原生增量', runId: 'x' });
  });
});

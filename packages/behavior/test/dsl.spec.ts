import { describe, expect, it } from 'vitest';
import { parseDsl, parseDuration } from '../src/dsl.js';

describe('parseDuration', () => {
  it('单值秒', () => {
    expect(parseDuration('2s')).toEqual({ minMs: 2000, maxMs: 2000 });
  });

  it('毫秒', () => {
    expect(parseDuration('750ms')).toEqual({ minMs: 750, maxMs: 750 });
  });

  it('区间带两个单位', () => {
    expect(parseDuration('1.5s-2.5s')).toEqual({ minMs: 1500, maxMs: 2500 });
  });

  it('区间省略第二个单位时继承', () => {
    expect(parseDuration('1.5-2.5s')).toEqual({ minMs: 1500, maxMs: 2500 });
  });

  it('分钟', () => {
    expect(parseDuration('1.5m')).toEqual({ minMs: 90_000, maxMs: 90_000 });
  });

  it('非法输入返回 null', () => {
    expect(parseDuration('abc')).toBeNull();
    expect(parseDuration('1s-2s-3s')).toBeNull();
  });
});

describe('parseDsl', () => {
  it('判据 8：无 :: 的整段 → 一条消息，内容完整', () => {
    const input = '第一行\n第二行，还有标点。';
    const result = parseDsl(input);
    expect(result.segments).toEqual([{ kind: 'message', text: input }]);
    expect(result.hasWait).toBe(false);
  });

  it('判据 6：三段 :: → 三条消息', () => {
    const result = parseDsl(':: 第一句\n:: 第二句\n:: 第三句');
    expect(result.segments).toHaveLength(3);
    expect(result.segments.map((s) => (s.kind === 'message' ? s.text : ''))).toEqual([
      '第一句',
      '第二句',
      '第三句',
    ]);
  });

  it('判据 7：::(2s) 抖动到 1.4–2.6s', () => {
    const result = parseDsl(':: 好\n::(2s)\n:: 我看看');
    expect(result.segments[1]).toEqual({ kind: 'pause', minMs: 1400, maxMs: 2600 });
  });

  it('显式区间不抖动', () => {
    const result = parseDsl('::(1.5s-2.5s)');
    expect(result.segments[0]).toEqual({ kind: 'pause', minMs: 1500, maxMs: 2500 });
  });

  it('::(wait 75s) 抖动 ±30% 并标记 hasWait', () => {
    const result = parseDsl(':: 先这样\n::(wait 75s)\n:: 还在吗');
    expect(result.hasWait).toBe(true);
    expect(result.segments[1]).toEqual({ kind: 'wait', minMs: 52_500, maxMs: 97_500 });
  });

  it('::(wait) 无参数走缺省，标记 useDefault', () => {
    const result = parseDsl('::(wait)');
    const seg = result.segments[0];
    expect(seg).toMatchObject({ kind: 'wait', minMs: 45_000, maxMs: 150_000, useDefault: true });
    expect(result.hasWait).toBe(true);
  });

  it('单独表情 → react', () => {
    const result = parseDsl('::😊');
    expect(result.segments).toEqual([{ kind: 'react', emoji: '😊' }]);
  });

  it('带 :: 的正文里表情仍按消息处理', () => {
    const result = parseDsl(':: 好的😊');
    expect(result.segments[0]).toEqual({ kind: 'message', text: '好的😊' });
  });

  it('空段落跳过，不产生空消息', () => {
    const result = parseDsl('::::\n::  \n:: 有内容');
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]).toEqual({ kind: 'message', text: '有内容' });
  });

  it('未知记号保留原文并告警', () => {
    const result = parseDsl('::(foo)\n:: 正文');
    expect(result.warnings).toHaveLength(1);
    expect(result.segments[0]).toMatchObject({ kind: 'message' });
  });

  it('未闭合括号按正文处理', () => {
    const result = parseDsl('::(2s');
    expect(result.warnings).toHaveLength(1);
    expect(result.segments[0]).toMatchObject({ kind: 'message' });
  });

  it('控制记号后紧跟正文时拆成两段', () => {
    const result = parseDsl('::(1s)好的');
    expect(result.segments).toEqual([
      { kind: 'pause', minMs: 700, maxMs: 1300 },
      { kind: 'message', text: '好的' },
    ]);
  });
});

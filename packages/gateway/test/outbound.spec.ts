import { describe, expect, it } from 'vitest';
import { parseSseChunk, RunAggregator } from '../src/outbound.js';

describe('RunAggregator', () => {
  it('三个 delta 拼成一句话，RUN_FINISHED 交出', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r1' });
    agg.push({ type: 'TEXT_MESSAGE_START', messageId: 'm1' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '你' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '好' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '呀' });
    const done = agg.push({ type: 'RUN_FINISHED', runId: 'r1' });
    expect(done).toEqual({ done: true, text: '你好呀', runId: 'r1' });
  });

  it('工具/步骤/状态事件不阻塞', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r2' });
    expect(agg.push({ type: 'TOOL_CALL_START' }).done).toBe(false);
    expect(agg.push({ type: 'STEP_STARTED' }).done).toBe(false);
    expect(agg.push({ type: 'STATE_DELTA' }).done).toBe(false);
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: 'ok' });
    expect(agg.push({ type: 'RUN_FINISHED', runId: 'r2' })).toEqual({ done: true, text: 'ok', runId: 'r2' });
  });

  it('RUN_ERROR 带错误信息收口', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'r3' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '半句' });
    const done = agg.push({ type: 'RUN_ERROR', message: 'engine down' });
    expect(done).toEqual({ done: true, text: '半句', runId: 'r3', error: 'engine down' });
  });

  it('新 run 开始会清空上一段文本', () => {
    const agg = new RunAggregator();
    agg.push({ type: 'RUN_STARTED', runId: 'a' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '旧' });
    agg.push({ type: 'RUN_STARTED', runId: 'b' });
    agg.push({ type: 'TEXT_MESSAGE_CONTENT', delta: '新' });
    expect(agg.push({ type: 'RUN_FINISHED', runId: 'b' })).toEqual({ done: true, text: '新', runId: 'b' });
  });
});

describe('parseSseChunk', () => {
  it('解析多帧并保留半帧', () => {
    const raw = 'id: 1\nevent: TEXT\ndata: {"type":"RUN_STARTED"}\n\nid: 2\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"x"}\n\nid: 3\ndata: {"ty';
    const { frames, rest } = parseSseChunk(raw);
    expect(frames).toHaveLength(2);
    expect(frames[0]?.id).toBe('1');
    expect(frames[1]?.data).toContain('TEXT_MESSAGE_CONTENT');
    expect(rest).toContain('"ty');
  });

  it('多行 data 用换行拼起来', () => {
    const { frames } = parseSseChunk('data: {"a":1,\ndata: "b":2}\n\n');
    expect(frames[0]?.data).toBe('{"a":1,\n"b":2}');
  });

  it('无 data 的心跳帧被丢弃', () => {
    const { frames } = parseSseChunk(': keep-alive\n\n');
    expect(frames).toHaveLength(0);
  });
});

import { createFakeClock, createSeededRng } from '@dsh-matrix/behavior';
import { describe, expect, it, vi } from 'vitest';
import type { InboundEnvelope } from '../src/bus.js';
import type { AgUiEvent } from '../src/outbound.js';
import { OutboundPipeline, type OutboundTarget } from '../src/outbound-pipeline.js';

function envelope(overrides: Partial<InboundEnvelope> = {}): InboundEnvelope {
  const now = Date.now();
  return {
    schemaVersion: '1.0',
    kind: 'im.inbound',
    orgId: 'corp',
    eventId: '$e1',
    traceId: '$e1',
    sessionId: 'im-dm-0123456789abcdef0123456789abcdef',
    userId: '@alice:hs',
    subjectRef: 'agent:pilot',
    matrix: { eventId: '$e1', roomId: '!dm:hs', threadRoot: '', senderMxid: '@alice:hs' },
    text: '在吗',
    occurredAt: new Date(now).toISOString(),
    deadline: new Date(now + 300_000).toISOString(),
    ...overrides,
  };
}

function stubTarget() {
  const sent: string[] = [];
  const react = vi.fn(async (_input: { roomId: string; eventId: string; emoji: string }) => {});
  const typing: Array<{ on: boolean }> = [];
  const target: OutboundTarget = {
    async sendMessage(input) {
      sent.push(input.text);
      return { eventId: `$m${sent.length}` };
    },
    async setTyping(_roomId, on) {
      typing.push({ on });
    },
    async react(input) {
      await react(input);
    },
  };
  return { target, sent, react, typing };
}

describe('出站链路', () => {
  it('把一段完整文本按 DSL 拆条投递', async () => {
    const clock = createFakeClock(0);
    const { target, sent } = stubTarget();
    const pipeline = new OutboundPipeline({
      sender: target,
      rng: createSeededRng(11),
      clock,
      sleep: async (ms) => {
        clock.advance(ms);
      },
    });

    const events: AgUiEvent[] = [
      { type: 'RUN_STARTED', runId: 'r1' },
      { type: 'TEXT_MESSAGE_CONTENT', delta: '先看结论' },
      { type: 'TEXT_MESSAGE_CONTENT', delta: '::(2s)::' },
      { type: 'TEXT_MESSAGE_CONTENT', delta: '再看依据' },
      { type: 'RUN_FINISHED', runId: 'r1' },
    ];

    const result = await pipeline.deliver(envelope(), events);
    expect(sent).toEqual(['先看结论', '再看依据']);
    expect(result.delivered).toBe(2);
    expect(result.hasWait).toBe(false);
  });

  it('遇 ::(wait) 停下并报告', async () => {
    const clock = createFakeClock(0);
    const { target, sent } = stubTarget();
    const pipeline = new OutboundPipeline({
      sender: target,
      rng: createSeededRng(11),
      clock,
      sleep: async (ms) => clock.advance(ms),
    });

    const result = await pipeline.deliver(envelope(), [
      { type: 'RUN_STARTED' },
      { type: 'TEXT_MESSAGE_CONTENT', delta: '第一条::(wait 30s)::追问' },
      { type: 'RUN_FINISHED' },
    ]);

    expect(sent).toEqual(['第一条']);
    expect(result.stoppedAtWait).toBe(true);
    expect(result.hasWait).toBe(true);
  });

  it('run 报错回执一条告警', async () => {
    const clock = createFakeClock(0);
    const { target, sent } = stubTarget();
    const pipeline = new OutboundPipeline({ sender: target, rng: createSeededRng(3), clock });

    const result = await pipeline.deliver(envelope(), [
      { type: 'RUN_STARTED' },
      { type: 'TEXT_MESSAGE_CONTENT', delta: '半截' },
      { type: 'RUN_ERROR', message: 'engine timeout' },
    ]);

    expect(result.error).toBe('engine timeout');
    expect(sent).toEqual(['⚠️ 执行失败：engine timeout']);
  });

  it('表情段走 reaction 而不是消息', async () => {
    const clock = createFakeClock(0);
    const { target, sent, react } = stubTarget();
    const pipeline = new OutboundPipeline({
      sender: target,
      rng: createSeededRng(5),
      clock,
      sleep: async (ms) => clock.advance(ms),
    });

    await pipeline.deliver(envelope(), [
      { type: 'RUN_STARTED' },
      { type: 'TEXT_MESSAGE_CONTENT', delta: '收到::😊' },
      { type: 'RUN_FINISHED' },
    ]);

    expect(sent).toEqual(['收到']);
    expect(react).toHaveBeenCalledOnce();
  });

  it('wait 到期后补投后续段落', async () => {
    vi.useFakeTimers();
    try {
      const clock = createFakeClock(0);
      const { target, sent } = stubTarget();
      const pipeline = new OutboundPipeline({
        sender: target,
        rng: createSeededRng(21),
        clock,
        sleep: async (ms) => clock.advance(ms),
      });

      const result = await pipeline.deliver(envelope(), [
        { type: 'RUN_STARTED' },
        { type: 'TEXT_MESSAGE_CONTENT', delta: '第一条::(wait 30s)::追问内容' },
        { type: 'RUN_FINISHED' },
      ]);
      expect(result.stoppedAtWait).toBe(true);
      expect(sent).toEqual(['第一条']);

      await vi.advanceTimersByTimeAsync(31_000);
      expect(sent).toEqual(['第一条', '追问内容']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('用户追问前可以撤掉挂起段', async () => {
    vi.useFakeTimers();
    try {
      const clock = createFakeClock(0);
      const { target, sent } = stubTarget();
      const pipeline = new OutboundPipeline({
        sender: target,
        rng: createSeededRng(21),
        clock,
        sleep: async (ms) => clock.advance(ms),
      });

      await pipeline.deliver(envelope(), [
        { type: 'RUN_STARTED' },
        { type: 'TEXT_MESSAGE_CONTENT', delta: '第一条::(wait 30s)::不该出现' },
        { type: 'RUN_FINISHED' },
      ]);

      expect(pipeline.cancelWait('im-dm-0123456789abcdef0123456789abcdef')).toBe(true);
      expect(pipeline.cancelWait('im-dm-0123456789abcdef0123456789abcdef')).toBe(false);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(sent).toEqual(['第一条']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('超长文本切成多条且不丢字', async () => {
    const clock = createFakeClock(0);
    const { target, sent } = stubTarget();
    const pipeline = new OutboundPipeline({
      sender: target,
      rng: createSeededRng(13),
      clock,
      sleep: async (ms) => clock.advance(ms),
    });
    const long = Array.from({ length: 400 }, (_, i) => `第${i}行：${'字'.repeat(20)}`).join('\n');
    expect(long.length).toBeGreaterThan(4000);

    await pipeline.deliver(envelope(), [
      { type: 'RUN_STARTED' },
      { type: 'TEXT_MESSAGE_CONTENT', delta: long },
      { type: 'RUN_FINISHED' },
    ]);

    expect(sent.length).toBeGreaterThan(1);
    for (const piece of sent) expect(piece.length).toBeLessThanOrEqual(4000);
    expect(sent.join('').replace(/\n/g, '')).toBe(long.replace(/\n/g, ''));
  });

  it('线程里回复带 threadRoot', async () => {    const clock = createFakeClock(0);
    const { target, sent } = stubTarget();
    const threadRoots: Array<string | undefined> = [];
    target.sendMessage = async (input) => {
      sent.push(input.text);
      threadRoots.push(input.threadRoot);
      return { eventId: `$m${sent.length}` };
    };
    const pipeline = new OutboundPipeline({
      sender: target,
      rng: createSeededRng(9),
      clock,
      sleep: async (ms) => clock.advance(ms),
    });

    await pipeline.deliver(
      envelope({ matrix: { eventId: '$e1', roomId: '!r:hs', threadRoot: '$root', senderMxid: '@a:hs' } }),
      [{ type: 'RUN_STARTED' }, { type: 'TEXT_MESSAGE_CONTENT', delta: '好' }, { type: 'RUN_FINISHED' }],
    );
    expect(threadRoots).toEqual(['$root']);
  });

  it('引擎原生事件（stream.delta / stream.done）也能投递', async () => {
    const clock = createFakeClock(0);
    const { target, sent } = stubTarget();
    const pipeline = new OutboundPipeline({ sender: target, rng: createSeededRng(5), clock, sleep: async (ms) => { clock.advance(ms); } });

    const result = await pipeline.deliver(envelope(), [
      { type: 'session.opened' },
      { type: 'stream.delta', text: '收到' },
      { type: 'stream.delta', text: '，这是 mock' },
      { type: 'stream.done', text: '收到，这是 mock' },
    ] as unknown as AgUiEvent[]);

    expect(sent).toEqual(['收到，这是 mock']);
    expect(result.delivered).toBe(1);
  });

  it('引擎原生 error 事件回执告警', async () => {
    const clock = createFakeClock(0);
    const { target, sent } = stubTarget();
    const pipeline = new OutboundPipeline({ sender: target, rng: createSeededRng(5), clock, sleep: async (ms) => { clock.advance(ms); } });

    const result = await pipeline.deliver(envelope(), [
      { type: 'session.opened' },
      { type: 'error', code: 'ENGINE_UNAVAILABLE', message: '引擎进程退出' },
    ] as unknown as AgUiEvent[]);

    expect(sent[0]).toContain('引擎进程退出');
    expect(result.error).toBe('引擎进程退出');
  });

  it('以智能体身份代发，而不是 AS 自己的 sender', async () => {
    const clock = createFakeClock(0);
    const { target, sent } = stubTarget();
    const senders: Array<string | undefined> = [];
    target.sendMessage = async (input) => {
      sent.push(input.text);
      senders.push(input.sender);
      return { eventId: `$m${sent.length}` };
    };
    const pipeline = new OutboundPipeline({ sender: target, rng: createSeededRng(7), clock, sleep: async (ms) => { clock.advance(ms); } });

    await pipeline.deliver(
      envelope({ agentLocalpart: 'dsh-pilot' }),
      [{ type: 'RUN_STARTED' }, { type: 'TEXT_MESSAGE_CONTENT', delta: '好' }, { type: 'RUN_FINISHED' }],
    );
    expect(senders).toEqual(['dsh-pilot']);
  });
});

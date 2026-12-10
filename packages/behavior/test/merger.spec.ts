import { describe, expect, it } from 'vitest';
import { createFakeClock } from '../src/clock.js';
import { type InboundMessage, Merger, type MergedTurn } from '../src/merger.js';
import { createSeededRng } from '../src/rng.js';

function setup(overrides: Partial<ConstructorParameters<typeof Merger>[0]> = {}) {
  const clock = createFakeClock(0);
  const turns: MergedTurn[] = [];
  const drops: string[] = [];
  const merger = new Merger({
    rng: createSeededRng(99),
    clock,
    resolveSessionKey: (orgId, senderId) => `butler:${orgId}#${senderId}`,
    onFlush: (turn) => {
      turns.push(turn);
    },
    onDrop: (info) => {
      drops.push(info.messageId);
    },
    ...overrides,
  });
  return { clock, turns, drops, merger };
}

const msg = (id: string, text: string, at = 0): InboundMessage => ({
  orgId: 'org-a',
  senderId: 'u-1',
  messageId: id,
  text,
  receivedAt: at,
});

describe('判据 1：三条消息间隔 500ms', () => {
  it('合成一个 turn，merged_count=3，保序', () => {
    const { clock, turns, merger } = setup();
    merger.push(msg('m1', '那个报告我看了，但是', 0));
    clock.advance(500);
    merger.push(msg('m2', '数据好像不对', 500));
    clock.advance(500);
    merger.push(msg('m3', '你看下第三页', 1000));
    clock.advance(1300);

    expect(turns).toHaveLength(1);
    const turn = turns[0];
    expect(turn?.mergedCount).toBe(3);
    expect(turn?.messageIds).toEqual(['m1', 'm2', 'm3']);
    expect(turn?.text).toBe('那个报告我看了，但是\n数据好像不对\n你看下第三页');
    expect(turn?.charCount).toBe(turn?.text.length ?? 0);
    expect(turn?.sessionKey).toBe('butler:org-a#u-1');
    expect(turn?.silenceMs).toBeGreaterThanOrEqual(600);
    expect(turn?.silenceMs).toBeLessThanOrEqual(1200);
  });
});

describe('判据 9：重复投递', () => {
  it('同 message_id 只处理一次', () => {
    const { clock, turns, merger } = setup();
    merger.push(msg('m1', '在吗', 0));
    merger.push(msg('m1', '在吗', 0));
    clock.advance(1300);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.mergedCount).toBe(1);
  });
});

describe('判据 10：撤回', () => {
  it('缓冲内撤回后不再出现在 turn 里', () => {
    const { clock, turns, merger } = setup();
    merger.push(msg('m1', '说错了', 0));
    merger.push(msg('m2', '算了重说', 0));
    expect(merger.remove('org-a', 'u-1', 'm1')).toBe(true);
    clock.advance(1300);
    expect(turns[0]?.mergedCount).toBe(1);
    expect(turns[0]?.text).toBe('算了重说');
  });

  it('撤回不存在的消息返回 false', () => {
    const { merger } = setup();
    expect(merger.remove('org-a', 'u-1', 'nope')).toBe(false);
  });
});

describe('单桶上限', () => {
  it('超过 20 条丢最旧并告警', () => {
    const { clock, turns, drops, merger } = setup();
    for (let i = 0; i < 25; i += 1) merger.push(msg(`m${i}`, `第${i}条`, 0));
    clock.advance(1300);

    expect(drops).toHaveLength(5);
    expect(drops).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
    expect(turns[0]?.mergedCount).toBe(20);
    expect(turns[0]?.messageIds[0]).toBe('m5');
  });
});

describe('硬顶', () => {
  it('持续刷屏超过 12–18s 强制 flush，不等短窗', () => {
    const { clock, turns, merger } = setup();
    for (let i = 0; i < 100; i += 1) {
      merger.push(msg(`h${i}`, '刷屏', clock.now()));
      clock.advance(200);
    }
    expect(turns.length).toBeGreaterThanOrEqual(1);
    expect(turns[0]?.mergedCount).toBeGreaterThan(10);
  });
});

describe('分桶', () => {
  it('不同 sender 各自成桶，互不合并', () => {
    const { clock, turns, merger } = setup();
    merger.push({ ...msg('a1', '甲的', 0), senderId: 'u-1' });
    merger.push({ ...msg('b1', '乙的', 0), senderId: 'u-2' });
    clock.advance(1300);
    expect(turns).toHaveLength(2);
    expect(turns.map((t) => t.senderId).sort()).toEqual(['u-1', 'u-2']);
  });
});

describe('flushAll / dispose', () => {
  it('flushAll 立即冲刷并等待回调', async () => {
    const { turns, merger } = setup();
    merger.push(msg('m1', '停机前最后一句', 0));
    await merger.flushAll();
    expect(turns).toHaveLength(1);
  });

  it('dispose 后定时器不再触发', () => {
    const { clock, turns, merger } = setup();
    merger.push(msg('m1', '丢掉', 0));
    merger.dispose();
    clock.advance(20_000);
    expect(turns).toHaveLength(0);
  });

  it('hasPending 反映桶内是否还有消息', async () => {
    const { merger } = setup();
    expect(merger.hasPending('org-a', 'u-1')).toBe(false);
    merger.push(msg('m1', 'x', 0));
    expect(merger.hasPending('org-a', 'u-1')).toBe(true);
    await merger.flushAll();
    expect(merger.hasPending('org-a', 'u-1')).toBe(false);
  });
});

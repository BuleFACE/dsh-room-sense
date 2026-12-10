import { describe, expect, it } from 'vitest';
import { createFakeClock } from '../src/clock.js';
import { createSeededRng } from '../src/rng.js';
import { WaitController, type WaitState } from '../src/wait.js';

function setup() {
  const clock = createFakeClock(0);
  const expiries: WaitState[] = [];
  const cancels: WaitState[] = [];
  const controller = new WaitController({
    rng: createSeededRng(31),
    clock,
    onExpire: (state) => {
      expiries.push(state);
    },
    onCancel: (state) => {
      cancels.push(state);
    },
  });
  const followUp = [{ kind: 'message', text: '还在吗' }] as const;
  return { clock, expiries, cancels, controller, followUp };
}

describe('判据 2：等待期间不投递', () => {
  it('arm 后到点前不触发', () => {
    const { clock, expiries, controller, followUp } = setup();
    controller.arm({
      sessionKey: 'butler:org-a#u-1',
      orgId: 'org-a',
      senderId: 'u-1',
      runId: 'r1',
      followUp,
      delayMs: 75_000,
    });
    clock.advance(74_999);
    expect(expiries).toHaveLength(0);
    clock.advance(1);
    expect(expiries).toHaveLength(1);
    expect(expiries[0]?.runId).toBe('r1');
  });
});

describe('判据 3：用户补充取消等待', () => {
  it('cancelBySender 返回 true，追问不再投递', () => {
    const { clock, expiries, cancels, controller, followUp } = setup();
    controller.arm({
      sessionKey: 'butler:org-a#u-1',
      orgId: 'org-a',
      senderId: 'u-1',
      runId: 'r1',
      followUp,
      delayMs: 75_000,
    });
    expect(controller.has('org-a', 'u-1')).toBe(true);
    expect(controller.cancelBySender('org-a', 'u-1')).toBe(true);
    clock.advance(200_000);
    expect(expiries).toHaveLength(0);
    expect(cancels).toHaveLength(1);
    expect(controller.has('org-a', 'u-1')).toBe(false);
  });

  it('没有等待时 cancel 返回 false', () => {
    const { controller } = setup();
    expect(controller.cancelBySender('org-a', 'u-1')).toBe(false);
  });
});

describe('判据 4：到期只投一次', () => {
  it('到期后继续推进时间不重复投递', () => {
    const { clock, expiries, controller, followUp } = setup();
    controller.arm({
      sessionKey: 'butler:org-a#u-1',
      orgId: 'org-a',
      senderId: 'u-1',
      runId: 'r1',
      followUp,
      delayMs: 45_000,
    });
    clock.advance(45_000);
    expect(expiries).toHaveLength(1);
    clock.advance(600_000);
    expect(expiries).toHaveLength(1);
  });
});

describe('判据 5：管家不输出 wait 就零干预', () => {
  it('不 arm 时没有任何定时器', () => {
    const { clock, expiries, controller } = setup();
    clock.advance(10 * 60_000);
    expect(expiries).toHaveLength(0);
    expect(controller.has('org-a', 'u-1')).toBe(false);
  });
});

describe('缺省等待采样', () => {
  it('不传 delayMs 时落在 45–150s', () => {
    const { clock, expiries, controller, followUp } = setup();
    controller.arm({
      sessionKey: 'butler:org-a#u-1',
      orgId: 'org-a',
      senderId: 'u-1',
      runId: 'r1',
      followUp,
    });
    clock.advance(44_999);
    expect(expiries).toHaveLength(0);
    clock.advance(150_001 - 44_999);
    expect(expiries).toHaveLength(1);
    const due = expiries[0]?.dueAt ?? 0;
    expect(due).toBeGreaterThanOrEqual(45_000);
    expect(due).toBeLessThanOrEqual(150_000);
  });
});

describe('重复 arm', () => {
  it('后一次覆盖前一次，只触发一次', () => {
    const { clock, expiries, controller, followUp } = setup();
    const base = {
      sessionKey: 'butler:org-a#u-1',
      orgId: 'org-a',
      senderId: 'u-1',
      followUp,
    };
    controller.arm({ ...base, runId: 'r1', delayMs: 30_000 });
    controller.arm({ ...base, runId: 'r2', delayMs: 60_000 });
    clock.advance(30_000);
    expect(expiries).toHaveLength(0);
    clock.advance(30_000);
    expect(expiries).toHaveLength(1);
    expect(expiries[0]?.runId).toBe('r2');
  });
});

describe('dispose', () => {
  it('清理所有计时器且不回调', () => {
    const { clock, expiries, controller, followUp } = setup();
    controller.arm({
      sessionKey: 'butler:org-a#u-1',
      orgId: 'org-a',
      senderId: 'u-1',
      runId: 'r1',
      followUp,
      delayMs: 10_000,
    });
    controller.dispose();
    clock.advance(20_000);
    expect(expiries).toHaveLength(0);
  });
});

import { describe, expect, it } from 'vitest';
import { buildSessionKey, evaluateTrigger, isValidSessionId, type TriggerInput } from '../src/trigger.js';

const base: TriggerInput = {
  eventId: '$e1',
  roomId: '!room:192.168.66.10',
  senderMxid: '@alice:192.168.66.10',
  type: 'm.room.message',
  content: { msgtype: 'm.text', body: '你好' },
  isDirect: false,
  agentMxid: '@dsh-pilot:192.168.66.10',
  agentLocalpart: 'dsh-pilot',
  allowedRooms: [],
  alreadyProcessed: false,
  isRoomMember: true,
};

describe('规则 1：只处理 m.room.message', () => {
  it('撤回事件被忽略', () => {
    expect(evaluateTrigger({ ...base, type: 'm.room.redaction' })).toEqual({
      hit: false,
      reason: 'not_message',
    });
  });

  it('成员事件被忽略', () => {
    expect(evaluateTrigger({ ...base, type: 'm.room.member' }).hit).toBe(false);
  });
});

describe('规则 2：防自激', () => {
  it('@dsh-* 发言不再触发', () => {
    expect(evaluateTrigger({ ...base, senderMxid: '@dsh-pilot:192.168.66.10', isDirect: true })).toEqual({
      hit: false,
      reason: 'self',
    });
  });

  it('普通用户不受影响', () => {
    expect(evaluateTrigger({ ...base, isDirect: true }).hit).toBe(true);
  });
});

describe('规则 3：幂等', () => {
  it('已处理事件忽略', () => {
    expect(evaluateTrigger({ ...base, alreadyProcessed: true, isDirect: true })).toEqual({
      hit: false,
      reason: 'duplicate',
    });
  });
});

describe('规则 4：编辑忽略', () => {
  it('m.replace 不触发', () => {
    const content = { 'msgtype': 'm.text', 'body': '* 改过', 'm.relates_to': { 'rel_type': 'm.replace' } };
    expect(evaluateTrigger({ ...base, content, isDirect: true })).toEqual({ hit: false, reason: 'edit' });
  });
});

describe('规则 5：房间 ACL 与成员', () => {
  it('不在白名单的房间忽略', () => {
    expect(evaluateTrigger({ ...base, allowedRooms: ['!other:x'], isDirect: true })).toEqual({
      hit: false,
      reason: 'room_not_allowed',
    });
  });

  it('白名单命中则通过', () => {
    expect(evaluateTrigger({ ...base, allowedRooms: [base.roomId], isDirect: true }).hit).toBe(true);
  });

  it('未入房忽略', () => {
    expect(evaluateTrigger({ ...base, isRoomMember: false, isDirect: true })).toEqual({
      hit: false,
      reason: 'not_member',
    });
  });
});

describe('规则 6：私聊', () => {
  it('私聊直接命中', () => {
    expect(evaluateTrigger({ ...base, isDirect: true })).toEqual({ hit: true, reason: 'dm' });
  });
});

describe('规则 7：群聊 @', () => {
  it('m.mentions 命中', () => {
    const content = { 'msgtype': 'm.text', 'body': '看下这个', 'm.mentions': { user_ids: [base.agentMxid] } };
    expect(evaluateTrigger({ ...base, content })).toEqual({ hit: true, reason: 'mention' });
  });

  it('body 里 @localpart 命中', () => {
    const content = { msgtype: 'm.text', body: '@dsh-pilot 帮我看下' };
    expect(evaluateTrigger({ ...base, content })).toEqual({ hit: true, reason: 'mention' });
  });

  it('没有 @ 不命中', () => {
    expect(evaluateTrigger(base)).toEqual({ hit: false, reason: 'no_mention' });
  });

  it('@ 别人不命中', () => {
    const content = { msgtype: 'm.text', body: '@dsh-other 你好' };
    expect(evaluateTrigger({ ...base, content }).hit).toBe(false);
  });
});

describe('sessionKey', () => {
  it('私聊键稳定且合法', () => {
    const a = buildSessionKey('dm', '@alice:192.168.66.10', 'dsh-pilot');
    const b = buildSessionKey('dm', '@alice:192.168.66.10', 'dsh-pilot');
    expect(a).toBe(b);
    expect(a).toMatch(/^im-dm-[0-9a-f]{32}$/);
    expect(isValidSessionId(a)).toBe(true);
  });

  it('不同人得到不同键', () => {
    expect(buildSessionKey('dm', '@alice:x', 'a')).not.toBe(buildSessionKey('dm', '@bob:x', 'a'));
  });

  it('线程键前缀正确', () => {
    const k = buildSessionKey('thread', '$root', 'dsh-pilot');
    expect(k).toMatch(/^im-th-[0-9a-f]{32}$/);
  });
});

import { createHash } from 'node:crypto';

/**
 * 触发判定：只回答"这条事件要不要交给智能体"，不做语义判断。
 *
 * 顺序短路：
 * 1. 必须是 m.room.message；
 * 2. sender 不在 @dsh-* 命名空间（防自激）；
 * 3. event_id 未处理过（幂等）；
 * 4. 编辑 / 撤回忽略；
 * 5. 房间在 ACL 内、智能体在房里；
 * 6. 私聊房间 → 命中；
 * 7. 群房间：m.mentions.user_ids 含本智能体，或 body 含 @localpart。
 */
export interface TriggerInput {
  readonly eventId: string;
  readonly roomId: string;
  readonly senderMxid: string;
  readonly type: string;
  readonly content: Record<string, unknown>;
  readonly isDirect: boolean;
  readonly agentMxid: string;
  readonly agentLocalpart: string;
  readonly allowedRooms: readonly string[];
  readonly alreadyProcessed: boolean;
  readonly isRoomMember: boolean;
}

export type TriggerDecision =
  | { readonly hit: true; readonly reason: 'dm' | 'mention' }
  | { readonly hit: false; readonly reason: string };

/** 本 AS 命名空间内的用户；任何 @dsh-* 发言都不应再触发智能体。 */
const OWN_NAMESPACE = /^@dsh-[^:]*:/;

function mentionsAgent(content: Record<string, unknown>, agentMxid: string): boolean {
  const mentions = content['m.mentions'];
  if (!mentions || typeof mentions !== 'object') return false;
  const ids = (mentions as Record<string, unknown>)['user_ids'];
  return Array.isArray(ids) && ids.includes(agentMxid);
}

export function evaluateTrigger(input: TriggerInput): TriggerDecision {
  if (input.type !== 'm.room.message') return { hit: false, reason: 'not_message' };
  if (OWN_NAMESPACE.test(input.senderMxid)) return { hit: false, reason: 'self' };
  if (input.alreadyProcessed) return { hit: false, reason: 'duplicate' };

  const relates = input.content['m.relates_to'];
  if (relates && typeof relates === 'object') {
    const relType = (relates as Record<string, unknown>)['rel_type'];
    if (relType === 'm.replace') return { hit: false, reason: 'edit' };
  }

  if (input.allowedRooms.length > 0 && !input.allowedRooms.includes(input.roomId)) {
    return { hit: false, reason: 'room_not_allowed' };
  }
  if (!input.isRoomMember) return { hit: false, reason: 'not_member' };

  if (input.isDirect) return { hit: true, reason: 'dm' };

  if (mentionsAgent(input.content, input.agentMxid)) return { hit: true, reason: 'mention' };

  const body = typeof input.content['body'] === 'string' ? input.content['body'] : '';
  if (body.includes(`@${input.agentLocalpart}`)) return { hit: true, reason: 'mention' };

  return { hit: false, reason: 'no_mention' };
}

/**
 * 会话键：sessionId 必须匹配 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$。
 *
 * - 私聊：im-dm-<sha256(senderMxid|agentId) 前 32 位>
 * - 线程：im-th-<sha256(threadRoot|agentId) 前 32 位>
 */
export function buildSessionKey(kind: 'dm' | 'thread', raw: string, agentId: string): string {
  const digest = createHash('sha256').update(`${raw}|${agentId}`).digest('hex').slice(0, 32);
  const tag = kind === 'dm' ? 'dm' : 'th';
  return `im-${tag}-${digest}`;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidSessionId(id: string): boolean {
  return SESSION_ID.test(id);
}

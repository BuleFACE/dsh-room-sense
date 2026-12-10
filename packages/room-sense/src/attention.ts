import type { Room } from './config.js';

export function score(
  room: Room,
  robots: Set<string>,
  sender: string,
  content: Record<string, unknown>,
  client = false,
) {
  if (robots.has(sender)) return [];
  if (room.directMember && !client)
    return sender === room.directMember ? [{ agent: room.agents[0]!, score: 1, reason: 'mention' }] : [];
  const text = typeof content.body === 'string' ? content.body : '';
  const ids = (content['m.mentions'] as { user_ids?: unknown } | undefined)?.user_ids;
  const targets = Array.isArray(ids)
    ? ids
    : client &&
        ('m.mentions' in content ||
          !!(content['m.relates_to'] as Record<string, unknown> | undefined)?.['m.in_reply_to'])
      ? []
      : text
          .replace(/^(?:>.*\r?\n)+\r?\n/u, '')
          .split(/[\s,，。!！?？、；]+/)
          .filter((x) => x.startsWith('@'));
  return room.agents.map((agent) => {
    if (targets.length)
      return targets.includes(agent)
        ? { agent, score: 1, reason: 'mention' }
        : { agent, score: 0, reason: 'other_target' };
    if (/谁来|帮忙|请.{0,8}(验证|分析|检查|处理)/u.test(text))
      return { agent, score: 0.6, reason: 'claim_candidate' };
    if (/故障|异常|报错|部署失败/u.test(text)) return { agent, score: 0.4, reason: 'domain' };
    return { agent, score: 0, reason: 'ambient' };
  });
}

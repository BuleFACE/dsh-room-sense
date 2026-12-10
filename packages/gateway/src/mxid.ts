/**
 * Matrix 用户标识的唯一构造与校验入口。
 *
 * 安全边界：AS 只被授权 `@dsh-*:<本 homeserver>` 这个命名空间。
 * 任何来自配置、NATS 信封或平台事件的 localpart 都必须先过这里，
 * 不允许凭字符串拼接就去代发消息或注册用户。
 */
export const AS_LOCALPART = /^dsh-[a-z0-9._=-]{1,60}$/;

export function assertAsLocalpart(localpart: string): void {
  if (!AS_LOCALPART.test(localpart)) {
    throw new Error(`非法 localpart（必须是 @dsh-* 命名空间）：${localpart}`);
  }
}

/**
 * 把「localpart 或完整 mxid」解析成本 homeserver 的完整 mxid。
 * 完整 mxid 必须是本 homeserver 的 @dsh-* 用户，防止跨服务器冒名。
 */
export function resolveSenderMxid(sender: string | undefined, serverName: string, fallbackMxid: string): string {
  if (!sender) return fallbackMxid;

  if (!sender.startsWith('@')) {
    assertAsLocalpart(sender);
    return `@${sender}:${serverName}`;
  }

  const body = sender.slice(1);
  const colon = body.indexOf(':');
  if (colon <= 0) throw new Error(`非法 mxid：${sender}`);
  const localpart = body.slice(0, colon);
  const server = body.slice(colon + 1);
  assertAsLocalpart(localpart);
  if (server !== serverName) throw new Error(`发送者不属于本 homeserver：${sender}`);
  return sender;
}

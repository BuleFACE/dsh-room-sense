/**
 * 虚拟用户供给：用 AppService 身份注册、设资料、拉进房间。
 *
 * Synapse 对 register 有限流，失败按 1s/2s/4s 退避；M_USER_IN_USE 视为成功。
 */
import { assertAsLocalpart, resolveSenderMxid } from './mxid.js';

export interface IdentityOptions {
  readonly homeserverUrl: string;
  readonly asToken: string;
  readonly serverName: string;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface EnsureUserInput {
  readonly localpart: string;
  readonly displayName: string;
  readonly avatarUrl?: string;
}

export interface EnsuredUser {
  readonly mxid: string;
  /** 平台侧用户 id，与 mxid 一一对应。 */
  readonly userId: string;
}

function mxidOf(localpart: string, serverName: string): string {
  return `@${localpart}:${serverName}`;
}

function platformUserIdOf(localpart: string): string {
  return `im-${localpart}`;
}

export async function ensureUser(options: IdentityOptions, input: EnsureUserInput): Promise<EnsuredUser> {
  assertAsLocalpart(input.localpart);
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const base = options.homeserverUrl.replace(/\/$/, '');
  const auth = { Authorization: `Bearer ${options.asToken}` };
  const mxid = mxidOf(input.localpart, options.serverName);

  const register = async (): Promise<void> => {
    const body: Record<string, unknown> = {
      username: input.localpart,
      displayname: input.displayName,
      inhibit_login: true,
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await doFetch(`${base}/_matrix/client/v3/register?kind=user`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) return;
      const text = await res.text();
      if (text.includes('M_USER_IN_USE')) return;
      if (res.status === 429 || res.status >= 500) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new Error(`register ${input.localpart} -> ${res.status} ${text.slice(0, 200)}`);
    }
  };

  await register();

  const profile: Array<[string, string]> = [['displayname', input.displayName]];
  if (input.avatarUrl) profile.push(['avatar_url', input.avatarUrl]);
  for (const [key, value] of profile) {
    const res = await doFetch(`${base}/_matrix/client/v3/profile/${encodeURIComponent(mxid)}/${key}`, {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ [key]: value }),
    });
    if (!res.ok) console.warn('[identity] 设置资料失败', mxid, key, res.status);
  }

  return { mxid, userId: platformUserIdOf(input.localpart) };
}

/** 把虚拟用户拉进房间；已经在房里不算失败。 */
export async function joinRoom(options: IdentityOptions, mxid: string, roomIdOrAlias: string): Promise<void> {
  if (!mxid) throw new Error('joinRoom 需要 mxid');
  const target = resolveSenderMxid(mxid, options.serverName, mxid);
  const doFetch = options.fetch ?? fetch;
  const base = options.homeserverUrl.replace(/\/$/, '');
  const res = await doFetch(
    `${base}/_matrix/client/v3/join/${encodeURIComponent(roomIdOrAlias)}?user_id=${encodeURIComponent(target)}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${options.asToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    },
  );
  if (!res.ok) {
    const text = await res.text();
    if (text.includes('M_FORBIDDEN') || text.includes('already')) {
      console.warn('[identity] 入群失败但可继续', mxid, roomIdOrAlias, res.status);
      return;
    }
    throw new Error(`join ${roomIdOrAlias} -> ${res.status} ${text.slice(0, 200)}`);
  }
}

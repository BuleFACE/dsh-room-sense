/**
 * 房间事实查询：是不是私聊、智能体在不在房里。
 *
 * 触发判定不能用「房间不在 GW_AGENTS.rooms 里就算私聊」这种推断：
 * AS 被任何人拉进任意群后，群消息都会被当成 DM。这里查 Synapse 的
 * joined_members，成员恰好两人且含智能体才算 DM；查不到一律 fail-closed。
 *
 * 结果按 (roomId, agentMxid) 缓存，正常 60s，失败 5s，避免每条消息都打 HS。
 */
export interface RoomFacts {
  /** 只有两名成员（智能体 + 一个真人）时为 true。 */
  readonly isDirect: boolean;
  /** 智能体虚拟用户是否在房里。 */
  readonly agentJoined: boolean;
}

export interface RoomDirectory {
  facts(roomId: string, agentMxid: string): Promise<RoomFacts>;
}

const NOT_JOINED: RoomFacts = { isDirect: false, agentJoined: false };

export interface MatrixRoomDirectoryOptions {
  readonly baseUrl: string;
  readonly asToken: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly ttlMs?: number;
  readonly failureTtlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

export function createMatrixRoomDirectory(options: MatrixRoomDirectoryOptions): RoomDirectory {
  const base = options.baseUrl.replace(/\/$/, '');
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 3_000;
  const ttlMs = options.ttlMs ?? 60_000;
  const failureTtlMs = options.failureTtlMs ?? 1_000;
  const maxEntries = options.maxEntries ?? 1_000;
  const cache = new Map<string, { facts: RoomFacts; expiresAt: number }>();

  const remember = (key: string, facts: RoomFacts, ttl: number): void => {
    if (cache.size >= maxEntries) {
      // 简单淘汰：先清过期，再清最早插入的一条
      const t = now();
      for (const [k, v] of cache) if (v.expiresAt <= t) cache.delete(k);
      if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
    }
    cache.set(key, { facts, expiresAt: now() + ttl });
  };

  return {
    async facts(roomId, agentMxid) {
      const key = `${roomId}|${agentMxid}`;
      const hit = cache.get(key);
      if (hit && hit.expiresAt > now()) return hit.facts;

      try {
        const q = new URLSearchParams({ user_id: agentMxid });
        const res = await doFetch(
          `${base}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members?${q.toString()}`,
          {
            headers: { Authorization: `Bearer ${options.asToken}` },
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        if (!res.ok) throw new Error(`joined_members ${res.status}`);
        const body = (await res.json()) as { joined?: Record<string, unknown> };
        const members = Object.keys(body.joined ?? {});
        const joined = members.includes(agentMxid);
        // 群里有且仅有智能体 + 一个真人，才算私聊
        const facts: RoomFacts = { isDirect: joined && members.length === 2, agentJoined: joined };
        remember(key, facts, ttlMs);
        return facts;
      } catch (err) {
        options.log?.('房间成员查询失败，按非私聊处理', { roomId, error: (err as Error).message });
        remember(key, NOT_JOINED, failureTtlMs);
        return NOT_JOINED;
      }
    },
  };
}

/**
 * Matrix 客户端发送器：以 AS 身份代发消息。
 *
 * 所有请求走 `?user_id=` 指定虚拟用户，服务端凭 AS token 授权。
 */
import { assertAsLocalpart, resolveSenderMxid } from './mxid.js';

export interface MatrixSenderOptions {
  readonly baseUrl: string;
  readonly asToken: string;
  readonly serverName: string;
  readonly senderLocalpart: string;
  readonly fetch?: typeof fetch;
  readonly txnId?: () => string;
  readonly timeoutMs?: number;
}

export interface SendMessageInput {
  readonly roomId: string;
  readonly text: string;
  readonly threadRoot?: string;
  /** 以哪个虚拟用户发（localpart 或完整 mxid）；缺省用 senderLocalpart。 */
  readonly sender?: string;
  /** 幂等事务号；重放同一业务步骤时必须传同一个，服务端只落一条。 */
  readonly txnId?: string;
}

export interface ReactInput {
  readonly roomId: string;
  readonly eventId: string;
  readonly emoji: string;
  readonly sender?: string;
  readonly txnId?: string;
}

export class MatrixSender {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly userId: string;
  private readonly serverName: string;
  private readonly doFetch: typeof fetch;
  private readonly txnId: () => string;
  private readonly timeoutMs: number;

  constructor(options: MatrixSenderOptions) {
    assertAsLocalpart(options.senderLocalpart);
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.asToken;
    this.serverName = options.serverName;
    this.userId = `@${options.senderLocalpart}:${options.serverName}`;
    this.doFetch = options.fetch ?? fetch;
    this.txnId = options.txnId ?? (() => crypto.randomUUID());
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private userFor(sender?: string): string {
    return resolveSenderMxid(sender, this.serverName, this.userId);
  }

  private async put(path: string, body: unknown, sender?: string): Promise<Record<string, unknown>> {
    const sep = path.includes('?') ? '&' : '?';
    const res = await this.doFetch(`${this.baseUrl}${path}${sep}user_id=${encodeURIComponent(this.userFor(sender))}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`matrix ${res.status} ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as Record<string, unknown>;
  }

  async sendMessage(input: SendMessageInput): Promise<{ eventId: string }> {
    const body: Record<string, unknown> = { msgtype: 'm.text', body: input.text };
    if (input.threadRoot) {
      body['m.relates_to'] = { rel_type: 'm.thread', event_id: input.threadRoot };
    }
    const res = await this.put(
      `/_matrix/client/v3/rooms/${encodeURIComponent(input.roomId)}/send/m.room.message/${input.txnId ?? this.txnId()}`,
      body,
      input.sender,
    );
    return { eventId: String(res['event_id'] ?? '') };
  }

  async setTyping(roomId: string, on: boolean, sender?: string): Promise<void> {
    await this.put(
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(this.userFor(sender))}`,
      { typing: on, timeout: on ? 5_000 : 0 },
      sender,
    );
  }

  async react(input: ReactInput): Promise<void> {
    await this.put(
      `/_matrix/client/v3/rooms/${encodeURIComponent(input.roomId)}/send/m.reaction/${input.txnId ?? this.txnId()}`,
      { 'm.relates_to': { rel_type: 'm.annotation', event_id: input.eventId, key: input.emoji } },
      input.sender,
    );
  }
}

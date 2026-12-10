/**
 * 平台内部接口客户端。
 *
 * - POST /internal/sessions            { userId, sessionId?, resume?, metadata? } → { sessionId, cwd }
 * - POST /internal/sessions/:id/turns  NDJSON，逐行 EngineEvent
 * - DELETE /internal/sessions/:id?reason=
 *
 * 鉴权：X-Internal-Token。
 */
export interface PlatformClientOptions {
  readonly baseUrl: string;
  readonly internalToken: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface OpenSessionInput {
  readonly userId: string;
  readonly sessionId?: string;
  readonly resume?: boolean;
  /** 允许空串：preset 未定时不传这个字段。 */
  readonly preset?: string;
}

export interface OpenSessionResult {
  readonly sessionId: string;
  readonly cwd: string;
}

export class SessionBusyError extends Error {
  constructor(readonly sessionId: string) {
    super(`SESSION_BUSY ${sessionId}`);
    this.name = 'SessionBusyError';
  }
}

export class PlatformClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: PlatformClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.token = options.internalToken;
    this.doFetch = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private headers(): Record<string, string> {
    return { 'Content-Type': 'application/json', 'X-Internal-Token': this.token };
  }

  async openSession(input: OpenSessionInput): Promise<OpenSessionResult> {
    const body: Record<string, unknown> = { userId: input.userId };
    if (input.sessionId) body['sessionId'] = input.sessionId;
    if (input.resume) body['resume'] = true;
    if (input.preset) body['metadata'] = { agentPreset: input.preset };

    const res = await this.doFetch(`${this.baseUrl}/internal/sessions`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`openSession ${res.status} ${await res.text()}`);
    const parsed = (await res.json()) as { sessionId?: string; cwd?: string };
    if (!parsed.sessionId) throw new Error('openSession 返回缺 sessionId');
    return { sessionId: parsed.sessionId, cwd: parsed.cwd ?? '' };
  }

  /**
   * 发起一轮，逐行消费 NDJSON。流正常结束即视为完成。
   * 409 抛 SessionBusyError，交给上层 nak 重投。
   */
  async turn(sessionId: string, text: string, onEvent?: (event: Record<string, unknown>) => void): Promise<void> {
    const res = await this.doFetch(`${this.baseUrl}/internal/sessions/${encodeURIComponent(sessionId)}/turns`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (res.status === 409) throw new SessionBusyError(sessionId);
    if (!res.ok || !res.body) throw new Error(`turn ${res.status} ${await res.text()}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          onEvent?.(JSON.parse(trimmed) as Record<string, unknown>);
        } catch {
          // 非 JSON 行（心跳）忽略
        }
      }
    }
    const last = buffer.trim();
    if (last) {
      try {
        onEvent?.(JSON.parse(last) as Record<string, unknown>);
      } catch {
        /* ignore */
      }
    }
  }

  async deleteSession(sessionId: string, reason = 'gateway'): Promise<void> {
    await this.doFetch(
      `${this.baseUrl}/internal/sessions/${encodeURIComponent(sessionId)}?reason=${encodeURIComponent(reason)}`,
      { method: 'DELETE', headers: this.headers(), signal: AbortSignal.timeout(this.timeoutMs) },
    );
  }
}

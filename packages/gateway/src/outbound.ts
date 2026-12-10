/**
 * C7 AG-UI 出口的最小客户端。
 *
 * 端点（platform-core）：
 *   GET /v1/sessions/:sid/agui/snapshot
 *   GET /v1/sessions/:sid/agui/events?afterCursor=&limit=
 *   GET /v1/sessions/:sid/agui/stream   SSE，支持 Last-Event-ID
 *
 * 鉴权：X-Internal-Token = c7.internalToken；fail-closed。
 */
export interface C7ClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
  /** 断线重连的首次退避，缺省 1s，指数增长到 30s。 */
  readonly retryBaseMs?: number;
}

export type AgUiEventType =
  | 'RUN_STARTED'
  | 'RUN_FINISHED'
  | 'RUN_ERROR'
  | 'STEP_STARTED'
  | 'STEP_FINISHED'
  | 'TEXT_MESSAGE_START'
  | 'TEXT_MESSAGE_CONTENT'
  | 'TEXT_MESSAGE_END'
  | 'TOOL_CALL_START'
  | 'TOOL_CALL_ARGS'
  | 'TOOL_CALL_END'
  | 'TOOL_CALL_RESULT'
  | 'STATE_SNAPSHOT'
  | 'STATE_DELTA'
  | 'SUBAGENT_STARTED'
  | 'SUBAGENT_FINISHED'
  | 'SUBAGENT_ERROR'
  | 'CUSTOM';

export interface AgUiEvent {
  readonly type: AgUiEventType;
  readonly runId?: string;
  readonly messageId?: string;
  readonly delta?: string;
  readonly message?: string;
  readonly code?: string;
  readonly [key: string]: unknown;
}

export interface RunDone {
  readonly done: true;
  readonly text: string;
  readonly runId: string;
  readonly error?: string;
}

/**
 * 平台 `/internal/sessions/:id/turns` 的 EngineEvent（小写驼点）→ AG-UI 事件。
 * 两套事件名并存：C7 是 AG-UI 大写，NDJSON 是引擎原生小写。
 */
const ENGINE_TO_AGUI: Record<string, AgUiEventType> = {
  'session.opened': 'RUN_STARTED',
  'turn.started': 'STEP_STARTED',
  'stream.delta': 'TEXT_MESSAGE_CONTENT',
  'stream.done': 'RUN_FINISHED',
  'tool.call': 'TOOL_CALL_START',
  'tool.result': 'TOOL_CALL_RESULT',
  error: 'RUN_ERROR',
};

const AGUI_TYPES = new Set<string>([
  'RUN_STARTED',
  'RUN_FINISHED',
  'RUN_ERROR',
  'STEP_STARTED',
  'STEP_FINISHED',
  'TEXT_MESSAGE_START',
  'TEXT_MESSAGE_CONTENT',
  'TEXT_MESSAGE_END',
  'TOOL_CALL_START',
  'TOOL_CALL_ARGS',
  'TOOL_CALL_END',
  'TOOL_CALL_RESULT',
  'STATE_SNAPSHOT',
  'STATE_DELTA',
  'SUBAGENT_STARTED',
  'SUBAGENT_FINISHED',
  'SUBAGENT_ERROR',
  'CUSTOM',
]);

/** 把引擎原生事件或 AG-UI 事件统一成 AgUiEvent；未知类型退化成 CUSTOM。 */
export function normalizeEvent(raw: Record<string, unknown>): AgUiEvent {
  const type = typeof raw['type'] === 'string' ? raw['type'] : '';
  if (AGUI_TYPES.has(type)) return raw as AgUiEvent;
  const mapped = ENGINE_TO_AGUI[type];
  if (!mapped) return { ...raw, type: 'CUSTOM' };
  if (mapped === 'TEXT_MESSAGE_CONTENT') {
    const delta = typeof raw['text'] === 'string' ? raw['text'] : typeof raw['delta'] === 'string' ? raw['delta'] : '';
    return { ...raw, type: mapped, delta };
  }
  return { ...raw, type: mapped };
}

/**
 * 聚合器：把 TEXT_MESSAGE_CONTENT 拼成完整文本，RUN_FINISHED / RUN_ERROR 时交出去。
 * 非文本事件（tool/step/state）最小集忽略，但必须消费掉，不能阻塞流。
 */
export class RunAggregator {
  private text = '';
  private runId = '';
  private started = false;

  push(event: AgUiEvent): { readonly done: false } | RunDone {
    switch (event.type) {
      case 'RUN_STARTED':
        this.text = '';
        this.runId = typeof event.runId === 'string' ? event.runId : '';
        this.started = true;
        return { done: false };
      case 'TEXT_MESSAGE_CONTENT':
        if (typeof event.delta === 'string') this.text += event.delta;
        return { done: false };
      case 'RUN_FINISHED':
        return {
          done: true,
          // 引擎可能在 stream.done 里带完整文本（delta 缺失时兜底）
          text: this.text || (typeof event['text'] === 'string' ? event['text'] : ''),
          runId: this.runId || (typeof event.runId === 'string' ? event.runId : ''),
        };
      case 'RUN_ERROR':
        return {
          done: true,
          text: this.text,
          runId: this.runId || (typeof event.runId === 'string' ? event.runId : ''),
          error: typeof event.message === 'string' ? event.message : (typeof event.code === 'string' ? event.code : 'run_error'),
        };
      default:
        return { done: false };
    }
  }

  /** 当前是否已经开始过一个 run。 */
  hasStarted(): boolean {
    return this.started;
  }
}

interface SseFrame {
  readonly event: string | undefined;
  readonly data: string;
  readonly id: string | undefined;
}

/** 逐帧解析 SSE。跨 chunk 的不完整行留在 buffer 里。 */
export function parseSseChunk(buffer: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = [];
  const normalized = buffer.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n\n');
  const rest = parts.pop() ?? '';
  for (const block of parts) {
    let event: string | undefined;
    let id: string | undefined;
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (data.length > 0) frames.push({ event, data: data.join('\n'), id });
  }
  return { frames, rest };
}

export interface C7StreamResume {
  /** 断点游标（SSE id）：首连就带 Last-Event-ID，平台只补之后的帧。 */
  readonly lastEventId?: string;
  /** 每收到一帧游标回调，供上层持久化（断线对账）。 */
  readonly onCursor?: (lastEventId: string) => void;
}

/**
 * SSE 客户端：自带重连（指数退避）与 Last-Event-ID 续传。
 * 只暴露 onEvent / close，不暴露原始流。
 */
export class C7Stream {
  private readonly options: C7ClientOptions;
  private readonly sessionId: string;
  private readonly onEvent: (event: AgUiEvent) => void;
  private readonly resume: C7StreamResume | undefined;
  private controller: AbortController | undefined;
  private closed = false;
  private lastId: string | undefined;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    options: C7ClientOptions,
    sessionId: string,
    onEvent: (event: AgUiEvent) => void,
    resume?: C7StreamResume,
  ) {
    this.options = options;
    this.sessionId = sessionId;
    this.onEvent = onEvent;
    this.resume = resume;
    this.lastId = resume?.lastEventId;
    void this.loop();
  }

  /** 当前（最后见到的）游标。 */
  lastEventId(): string | undefined {
    return this.lastId;
  }

  private async loop(): Promise<void> {
    while (!this.closed) {
      try {
        await this.connectOnce();
        this.attempt = 0;
      } catch (err) {
        if (this.closed) return;
        console.error('[c7] 流中断，准备重连', (err as Error).message);
      }
      if (this.closed) return;
      const base = this.options.retryBaseMs ?? 1000;
      const delay = Math.min(base * 2 ** this.attempt, 30_000);
      this.attempt += 1;
      await new Promise<void>((resolve) => {
        this.timer = setTimeout(resolve, delay);
      });
    }
  }

  private async connectOnce(): Promise<void> {
    const doFetch = this.options.fetch ?? fetch;
    this.controller = new AbortController();
    const headers: Record<string, string> = { 'X-Internal-Token': this.options.token, Accept: 'text/event-stream' };
    if (this.lastId) headers['Last-Event-ID'] = this.lastId;

    const res = await doFetch(`${this.options.baseUrl}/v1/sessions/${encodeURIComponent(this.sessionId)}/agui/stream`, {
      headers,
      signal: this.controller.signal,
    });
    if (!res.ok || !res.body) throw new Error(`C7 stream ${res.status}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { frames, rest } = parseSseChunk(buffer);
      buffer = rest;
      for (const frame of frames) {
        if (frame.id) {
          this.lastId = frame.id;
          this.resume?.onCursor?.(frame.id);
        }
        let payload: unknown;
        try {
          payload = JSON.parse(frame.data);
        } catch {
          continue;
        }
        const raw = payload as AgUiEvent;
        const event: AgUiEvent =
          typeof raw.type === 'string' ? raw : { ...raw, type: (frame.event as AgUiEventType) ?? 'CUSTOM' };
        this.onEvent(event);
      }
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.controller?.abort();
  }
}

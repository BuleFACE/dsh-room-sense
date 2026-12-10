/**
 * 出站 DSL 解析。
 *
 * 语法（docs/02-行为契约-v3.md §4）：
 *   :: 正文内容            一条独立消息
 *   ::(2s)                 停顿，中位数 2 秒，实际 ±30% 抖动
 *   ::(1.5s-2.5s)          显式区间
 *   ::(wait 75s)           进入等待：本条之后的正文延后投递
 *   ::(wait)               缺省等待（中位数 80s，截断 45–150s）
 *   ::😊                    单独一条表情
 *
 * 解析只做结构判断，不做语义判断。
 */
export type Segment =
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'pause'; readonly minMs: number; readonly maxMs: number }
  | {
      readonly kind: 'wait';
      readonly minMs: number;
      readonly maxMs: number;
      /** true 表示 `::(wait)` 未给时长，由上层用对数正态采样。 */
      readonly useDefault?: boolean;
    }
  | { readonly kind: 'react'; readonly emoji: string };

export interface ParseResult {
  readonly segments: readonly Segment[];
  /** 是否出现 ::(wait)；出现则其后的 message 段属于追问。 */
  readonly hasWait: boolean;
  readonly warnings: readonly string[];
}

const MARK = '::';
const JITTER = 0.3;
const DEFAULT_WAIT = { minMs: 45_000, maxMs: 150_000 } as const;

function toMs(value: number, unit: string | null): number {
  switch (unit) {
    case 'ms':
      return value;
    case 'm':
      return value * 60_000;
    default:
      return value * 1_000;
  }
}

interface Amount {
  readonly value: number;
  readonly unit: string | null;
}

function parseAmount(raw: string): Amount | null {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/i.exec(raw.trim());
  if (!m) return null;
  const unit = m[2]?.toLowerCase() ?? null;
  return { value: Number(m[1]), unit };
}

/** 把 `2s` / `1.5s-2.5s` / `1.5-2.5s` / `750ms` 解析成毫秒区间，非法返回 null。 */
export function parseDuration(raw: string): { readonly minMs: number; readonly maxMs: number } | null {
  const parts = raw.split('-');
  if (parts.length > 2) return null;

  const first = parseAmount(parts[0] ?? '');
  if (!first) return null;

  if (parts.length === 1) {
    const ms = toMs(first.value, first.unit);
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return { minMs: ms, maxMs: ms };
  }

  const second = parseAmount(parts[1] ?? '');
  if (!second) return null;
  // 第二段省略单位时继承第一段，例如 `1.5-2.5s`
  const unit = second.unit ?? first.unit;
  const a = toMs(first.value, first.unit);
  const b = toMs(second.value, unit);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
  return a <= b ? { minMs: a, maxMs: b } : { minMs: b, maxMs: a };
}

/** 单值加 ±30% 抖动；显式区间原样返回。 */
function withJitter(range: { minMs: number; maxMs: number }): { minMs: number; maxMs: number } {
  if (range.minMs !== range.maxMs) return range;
  return {
    minMs: Math.round(range.minMs * (1 - JITTER)),
    maxMs: Math.round(range.maxMs * (1 + JITTER)),
  };
}

const EMOJI_SEQUENCE =
  /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\uFE0F|\u200D|\s)+$/u;

function isEmojiOnly(text: string): boolean {
  return EMOJI_SEQUENCE.test(text) && /\p{Extended_Pictographic}/u.test(text);
}

function controlOf(inside: string): Segment | null {
  const lowered = inside.toLowerCase();
  if (lowered === 'wait') {
    return { kind: 'wait', minMs: DEFAULT_WAIT.minMs, maxMs: DEFAULT_WAIT.maxMs, useDefault: true };
  }
  if (lowered.startsWith('wait')) {
    const range = parseDuration(inside.slice(4));
    if (!range) return null;
    const jittered = withJitter(range);
    return { kind: 'wait', minMs: jittered.minMs, maxMs: jittered.maxMs };
  }
  const range = parseDuration(inside);
  if (!range) return null;
  const jittered = withJitter(range);
  return { kind: 'pause', minMs: jittered.minMs, maxMs: jittered.maxMs };
}

function normalize(raw: string): string {
  return raw.replace(/^[ \t]+/, '').replace(/\s+$/, '');
}

export function parseDsl(input: string): ParseResult {
  const segments: Segment[] = [];
  const warnings: string[] = [];

  const marks: number[] = [];
  for (let i = 0; i + 1 < input.length; i += 1) {
    if (input[i] === ':' && input[i + 1] === ':') {
      marks.push(i);
      i += 1;
    }
  }

  const pushText = (raw: string): void => {
    const text = normalize(raw);
    if (!text) return; // 空段落跳过，不发空消息
    if (isEmojiOnly(text)) {
      segments.push({ kind: 'react', emoji: text });
      return;
    }
    segments.push({ kind: 'message', text });
  };

  if (marks.length === 0) {
    pushText(input);
    return { segments, hasWait: false, warnings };
  }

  pushText(input.slice(0, marks[0]));

  for (let k = 0; k < marks.length; k += 1) {
    const start = (marks[k] ?? 0) + MARK.length;
    const end = k + 1 < marks.length ? (marks[k + 1] ?? input.length) : input.length;
    const raw = input.slice(start, end);
    const trimmed = raw.replace(/^[ \t]+/, '');

    if (trimmed.startsWith('(')) {
      const close = trimmed.indexOf(')');
      if (close === -1) {
        warnings.push(`未闭合的记号 ::${trimmed.slice(0, 20)}，按正文处理`);
        pushText(raw);
        continue;
      }
      const inside = trimmed.slice(1, close).trim();
      const control = controlOf(inside);
      if (!control) {
        warnings.push(`未知记号 ::(${inside})，按正文处理`);
        pushText(raw);
        continue;
      }
      segments.push(control);
      const rest = trimmed.slice(close + 1);
      if (rest.trim()) pushText(rest);
      continue;
    }

    pushText(raw);
  }

  return { segments, hasWait: segments.some((s) => s.kind === 'wait'), warnings };
}

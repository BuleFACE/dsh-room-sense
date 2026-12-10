import type { AttachmentRef } from '@dsh-matrix/behavior';
import { assertAsLocalpart, resolveSenderMxid } from './mxid.js';

/**
 * 文件入站与出站（契约 §5）。
 *
 * - 入站：Matrix 的 m.file / m.image / m.audio / m.video → AttachmentRef（mxc 引用，顺序保留）
 * - 出站：引擎产物链接 < 10MB 下载后作为附件发；≥ 10MB 直接发链接；
 *   映射未落地（只有本地路径）→ 降级发「文件已生成，路径 xxx」
 *
 * 网关不读本地文件系统：出站只接受 http(s) 链接或 mxc 引用，路径只用于降级提示。
 */

/** 附件阈值：10MB（契约固定值，不是可调参数）。 */
export const FILE_THRESHOLD_BYTES = 10 * 1024 * 1024;

const MXC_PREFIX = 'mxc://';

/** Matrix 文件类 msgtype → 附件大类。 */
const FILE_MSGTYPES: Record<string, AttachmentRef['kind']> = {
  'm.image': 'image',
  'm.file': 'file',
  'm.audio': 'file',
  'm.video': 'file',
};

/**
 * 从 Matrix 消息 content 抽出附件引用。非文件消息返回空数组。
 *
 * 只认本地媒体库的 mxc:// 引用；加密附件（content.file）不在最小集内。
 */
export function parseMatrixAttachments(content: Record<string, unknown>): AttachmentRef[] {
  const msgtype = typeof content['msgtype'] === 'string' ? content['msgtype'] : '';
  const kind = FILE_MSGTYPES[msgtype];
  if (!kind) return [];

  const url = typeof content['url'] === 'string' ? content['url'] : '';
  if (!url.startsWith(MXC_PREFIX)) return [];

  const info =
    content['info'] && typeof content['info'] === 'object'
      ? (content['info'] as Record<string, unknown>)
      : ({} as Record<string, unknown>);

  const fileName =
    typeof content['filename'] === 'string'
      ? content['filename']
      : typeof content['body'] === 'string'
        ? content['body']
        : undefined;
  const size = typeof info['size'] === 'number' ? info['size'] : undefined;
  const mime = typeof info['mimetype'] === 'string' ? info['mimetype'] : undefined;

  return [
    {
      kind,
      uri: url,
      ...(fileName !== undefined ? { name: fileName } : {}),
      ...(size !== undefined ? { sizeBytes: size } : {}),
      ...(mime !== undefined ? { mime } : {}),
    },
  ];
}

/** 文件消息没正文时，给引擎一句纯事实的说明（不做任何语义判断）。 */
export function attachmentHint(attachments: readonly AttachmentRef[] | undefined): string {
  if (!attachments || attachments.length === 0) return '';
  return attachments
    .map((a) => {
      const name = a.name ?? a.uri;
      const mime = a.mime ?? '未知类型';
      const size = a.sizeBytes === undefined ? '大小未知' : formatBytes(a.sizeBytes);
      return `[附件] ${name}（${mime}，${size}）`;
    })
    .join('\n');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * 给引擎的文本：文件消息的 body 通常就是文件名，单发它丢大小/类型；
 * 有附件时补一行纯事实说明；body 与文件名相同则不重复。
 */
export function composeTurnText(text: string, attachments: readonly AttachmentRef[] | undefined): string {
  const hint = attachmentHint(attachments);
  if (!hint) return text;
  const body = text.trim();
  if (!body || attachments?.some((a) => a.name === body)) return hint;
  return `${text}\n${hint}`;
}

/** 平台映射出的一个产物文件；只有 path 表示链接映射还没落地。 */
export interface DeliverableFile {
  readonly url?: string;
  readonly path?: string;
  readonly name?: string;
  readonly sizeBytes?: number;
  readonly mime?: string;
}

export interface FileTarget {
  readonly roomId: string;
  readonly threadRoot?: string;
  /** 智能体 localpart，出站必须用它代发。 */
  readonly sender?: string;
}

export type FileDelivery = 'attachment' | 'link' | 'degraded';

/** 下载超过阈值时抛这个，交给上层回退成链接。 */
export class FileTooLargeError extends Error {
  constructor(message = 'file too large') {
    super(message);
    this.name = 'FileTooLargeError';
  }
}

/** 出站文件需要的 Matrix 能力；抽成接口，测试注入桩。 */
export interface MediaTransport {
  /** 拿不到大小返回 null。 */
  sizeOf(url: string): Promise<number | null>;
  /** 下载；超过 maxBytes 必须抛 FileTooLargeError，不能把整个文件读进内存。 */
  download(url: string, maxBytes: number): Promise<{ data: Uint8Array; mime: string; size: number }>;
  /** 上传到 Matrix 媒体库，返回 mxc:// 引用。 */
  upload(input: { data: Uint8Array; name: string; mime: string }): Promise<string>;
  sendFile(input: {
    target: FileTarget;
    mxc: string;
    name: string;
    size: number;
    mime: string;
  }): Promise<void>;
  sendText(input: { target: FileTarget; text: string }): Promise<void>;
}

export interface FileDelivererDeps {
  readonly transport: MediaTransport;
  readonly thresholdBytes?: number;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
}

/**
 * 出站文件决策：< 阈值 → 下载 + 上传 + m.file；≥ 阈值 → 文本链接；
 * 无链接 → 降级提示；任何一步失败 → 回退成链接，绝不静默吞掉。
 */
export class FileDeliverer {
  private readonly transport: MediaTransport;
  private readonly threshold: number;
  private readonly log: ((msg: string, meta?: Record<string, unknown>) => void) | undefined;

  constructor(deps: FileDelivererDeps) {
    this.transport = deps.transport;
    this.threshold = deps.thresholdBytes ?? FILE_THRESHOLD_BYTES;
    this.log = deps.log;
  }

  async deliver(target: FileTarget, file: DeliverableFile): Promise<FileDelivery> {
    const name = file.name ?? nameFromUrl(file.url) ?? '文件';

    // 映射未落地：只发路径提示（契约 §5 的降级分支）
    if (!file.url) {
      const where = file.path ? `路径 ${file.path}` : `名称 ${name}`;
      await this.transport.sendText({ target, text: `文件已生成，${where}` });
      return 'degraded';
    }

    const url = file.url;
    let size = file.sizeBytes ?? (await this.safeSize(url));

    if (size !== null && size >= this.threshold) {
      await this.sendLink(target, name, url, size);
      return 'link';
    }

    try {
      const downloaded = size === null || size < this.threshold
        ? await this.transport.download(url, this.threshold)
        : undefined;
      if (!downloaded) {
        await this.sendLink(target, name, url, size ?? undefined);
        return 'link';
      }
      if (downloaded.size >= this.threshold) {
        await this.sendLink(target, name, url, downloaded.size);
        return 'link';
      }
      const mime = file.mime ?? downloaded.mime;
      const mxc = await this.transport.upload({ data: downloaded.data, name, mime });
      await this.transport.sendFile({ target, mxc, name, size: downloaded.size, mime });
      return 'attachment';
    } catch (err) {
      this.log?.('文件发送失败，回退链接', { name, url, error: (err as Error).message });
      await this.sendLink(target, name, url, size ?? undefined);
      return 'link';
    }
  }

  private async safeSize(url: string): Promise<number | null> {
    try {
      return await this.transport.sizeOf(url);
    } catch {
      return null;
    }
  }

  private async sendLink(target: FileTarget, name: string, url: string, size: number | undefined): Promise<void> {
    const sizeText = size === undefined ? '' : `（${formatBytes(size)}，超过 ${formatBytes(this.threshold)} 上限）`;
    await this.transport.sendText({ target, text: `文件 ${name} 已生成：${url}${sizeText}` });
  }
}

function nameFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    const last = parsed.pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : undefined;
  } catch {
    return undefined;
  }
}

export interface MatrixMediaOptions {
  readonly baseUrl: string;
  readonly asToken: string;
  readonly serverName: string;
  readonly senderLocalpart: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly txnId?: () => string;
  /**
   * 允许直接下载的外部主机（host 或 host:port）。默认空：只允许 mxc://（本 homeserver 媒体库）。
   * 外部链接一律不带 AS token，避免把令牌发给第三方；不在白名单则回退成文本链接。
   */
  readonly externalHostAllowlist?: readonly string[];
}

function hostAllowed(url: URL, allowlist: readonly string[]): boolean {
  const host = url.host.toLowerCase();
  const hostname = url.hostname.toLowerCase();
  return allowlist.some((entry) => {
    const e = entry.trim().toLowerCase();
    return e.length > 0 && (e === host || e === hostname);
  });
}

/**
 * 真实 Matrix 媒体传输：下载走媒体库，上传走 /_matrix/media/v3/upload，
 * 发送走 rooms/.../send/m.room.message。所有 Matrix 请求带 AS token 与 user_id；
 * 外部 HTTP(S) 链接不带任何凭据，且必须显式进白名单。
 */
export function createMatrixMediaTransport(options: MatrixMediaOptions): MediaTransport {
  assertAsLocalpart(options.senderLocalpart);
  const baseUrl = options.baseUrl.replace(/\/$/, '');
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const txnId = options.txnId ?? (() => crypto.randomUUID());
  const agentMxid = `@${options.senderLocalpart}:${options.serverName}`;
  const externalAllowlist = options.externalHostAllowlist ?? [];

  const userFor = (sender?: string): string => resolveSenderMxid(sender, options.serverName, agentMxid);

  const authHeaders = (extra?: Record<string, string>): Record<string, string> => ({
    Authorization: `Bearer ${options.asToken}`,
    ...extra,
  });

  /**
   * mxc → 本 homeserver 媒体库（带 AS token）；
   * http(s) → 仅白名单主机、不带任何凭据；其他协议直接拒绝。
   */
  const downloadTarget = (url: string): { url: string; auth: boolean } => {
    if (url.startsWith(MXC_PREFIX)) {
      const rest = url.slice(MXC_PREFIX.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) throw new Error(`非法 mxc：${url}`);
      const server = rest.slice(0, slash);
      const mediaId = rest.slice(slash + 1);
      return {
        url: `${baseUrl}/_matrix/media/v3/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`,
        auth: true,
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`非法文件链接：${url}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`不允许的文件协议：${parsed.protocol}`);
    }
    if (!hostAllowed(parsed, externalAllowlist)) {
      throw new Error(`外部文件主机不在白名单：${parsed.host}`);
    }
    return { url: parsed.toString(), auth: false };
  };

  return {
    async sizeOf(url) {
      const target = downloadTarget(url);
      const res = await doFetch(target.url, {
        method: 'HEAD',
        headers: target.auth ? authHeaders() : {},
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const len = Number(res.headers.get('content-length') ?? '');
      return Number.isFinite(len) && len > 0 ? len : null;
    },

    async download(url, maxBytes) {
      const target = downloadTarget(url);
      const res = await doFetch(target.url, {
        headers: target.auth ? authHeaders() : {},
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`media ${res.status}`);
      const mime = res.headers.get('content-type') ?? 'application/octet-stream';
      const declared = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new FileTooLargeError(`content-length ${declared} > ${maxBytes}`);
      }
      if (!res.body) throw new Error('media 响应无 body');

      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new FileTooLargeError(`读到 ${total}B 超过阈值 ${maxBytes}`);
        }
        chunks.push(value);
      }
      const data = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { data, mime, size: total };
    },

    async upload({ data, name, mime }) {
      const q = new URLSearchParams({ filename: name, user_id: userFor() });
      const res = await doFetch(`${baseUrl}/_matrix/media/v3/upload?${q.toString()}`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': mime }),
        body: data,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`media upload ${res.status} ${(await res.text()).slice(0, 120)}`);
      const body = (await res.json()) as Record<string, unknown>;
      const uri = typeof body['content_uri'] === 'string' ? body['content_uri'] : '';
      if (!uri.startsWith(MXC_PREFIX)) throw new Error('media upload 未返回 content_uri');
      return uri;
    },

    async sendFile({ target, mxc, name, size, mime }) {
      const msgtype = mime.startsWith('image/') ? 'm.image' : 'm.file';
      const content: Record<string, unknown> = {
        msgtype,
        body: name,
        filename: name,
        url: mxc,
        info: { size, mimetype: mime },
      };
      if (target.threadRoot) {
        content['m.relates_to'] = { rel_type: 'm.thread', event_id: target.threadRoot };
      }
      await sendRoomEvent(target, content);
    },

    async sendText({ target, text }) {
      const content: Record<string, unknown> = { msgtype: 'm.text', body: text };
      if (target.threadRoot) {
        content['m.relates_to'] = { rel_type: 'm.thread', event_id: target.threadRoot };
      }
      await sendRoomEvent(target, content);
    },
  };

  async function sendRoomEvent(target: FileTarget, content: Record<string, unknown>): Promise<void> {
    const q = new URLSearchParams({ user_id: userFor(target.sender) });
    const res = await doFetch(
      `${baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(target.roomId)}/send/m.room.message/${txnId()}?${q.toString()}`,
      {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(content),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!res.ok) throw new Error(`matrix ${res.status} ${(await res.text()).slice(0, 120)}`);
  }
}

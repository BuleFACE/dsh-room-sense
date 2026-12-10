import { describe, expect, it, vi } from 'vitest';
import {
  attachmentHint,
  composeTurnText,
  createMatrixMediaTransport,
  FILE_THRESHOLD_BYTES,
  FileDeliverer,
  FileTooLargeError,
  formatBytes,
  parseMatrixAttachments,
  type MediaTransport,
} from '../src/files.js';

const MB = 1024 * 1024;
const target = { roomId: '!dm:hs', sender: 'dsh-pilot' };

function stubTransport(overrides: Partial<MediaTransport> = {}): MediaTransport {
  return {
    sizeOf: vi.fn(async () => null),
    download: vi.fn(async () => ({ data: new Uint8Array(1024), mime: 'application/pdf', size: 1024 })),
    upload: vi.fn(async () => 'mxc://hs/media-1'),
    sendFile: vi.fn(async () => {}),
    sendText: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('parseMatrixAttachments', () => {
  it('m.file 带 info → 名称/大小/类型都保留', () => {
    const refs = parseMatrixAttachments({
      msgtype: 'm.file',
      body: '季度报告.pdf',
      url: 'mxc://hs/abc123',
      info: { size: 12345, mimetype: 'application/pdf' },
    });
    expect(refs).toEqual([
      { kind: 'file', uri: 'mxc://hs/abc123', name: '季度报告.pdf', sizeBytes: 12345, mime: 'application/pdf' },
    ]);
  });

  it('m.image → kind=image，filename 优先于 body', () => {
    const refs = parseMatrixAttachments({
      msgtype: 'm.image',
      body: 'image.png',
      filename: '截图.png',
      url: 'mxc://hs/img',
      info: { size: 100, mimetype: 'image/png' },
    });
    expect(refs[0]?.kind).toBe('image');
    expect(refs[0]?.name).toBe('截图.png');
  });

  it('普通文本消息没有附件', () => {
    expect(parseMatrixAttachments({ msgtype: 'm.text', body: '你好' })).toEqual([]);
  });

  it('加密附件/缺 mxc 一律忽略', () => {
    expect(parseMatrixAttachments({ msgtype: 'm.file', body: 'x', file: { url: 'mxc://hs/e' } })).toEqual([]);
    expect(parseMatrixAttachments({ msgtype: 'm.file', body: 'x', url: 'https://x/y' })).toEqual([]);
  });

  it('attachmentHint 给出纯事实描述', () => {
    expect(attachmentHint([{ kind: 'file', uri: 'mxc://hs/a', name: 'a.pdf', sizeBytes: 2 * MB, mime: 'application/pdf' }])).toBe(
      '[附件] a.pdf（application/pdf，2.0MB）',
    );
    expect(attachmentHint(undefined)).toBe('');
  });

  it('composeTurnText：同名 body 不重复，附言保留', () => {
    const ref = [{ kind: 'file' as const, uri: 'mxc://hs/a', name: 'a.pdf', sizeBytes: 2 * MB, mime: 'application/pdf' }];
    expect(composeTurnText('a.pdf', ref)).toBe('[附件] a.pdf（application/pdf，2.0MB）');
    expect(composeTurnText('', ref)).toBe('[附件] a.pdf（application/pdf，2.0MB）');
    expect(composeTurnText('看下这个', ref)).toBe('看下这个\n[附件] a.pdf（application/pdf，2.0MB）');
    expect(composeTurnText('普通消息', [])).toBe('普通消息');
  });
});

describe('FileDeliverer：小于阈值发附件', () => {
  it('已知大小 < 10MB → 下载、上传、发 m.file', async () => {
    const t = stubTransport({
      sizeOf: vi.fn(async () => 2 * MB),
      download: vi.fn(async () => ({ data: new Uint8Array(3), mime: 'application/pdf', size: 2 * MB })),
    });
    const d = new FileDeliverer({ transport: t });
    expect(await d.deliver(target, { url: 'https://pf/f.pdf', name: 'f.pdf' })).toBe('attachment');
    expect(t.download).toHaveBeenCalledWith('https://pf/f.pdf', FILE_THRESHOLD_BYTES);
    expect(t.upload).toHaveBeenCalledOnce();
    expect(t.sendFile).toHaveBeenCalledWith(
      expect.objectContaining({ mxc: 'mxc://hs/media-1', name: 'f.pdf', size: 2 * MB, mime: 'application/pdf' }),
    );
    expect(t.sendText).not.toHaveBeenCalled();
  });

  it('大小未知时先下载，拿到实际大小再决定', async () => {
    const t = stubTransport({
      download: vi.fn(async () => ({ data: new Uint8Array(1), mime: 'text/csv', size: 512 * 1024 })),
    });
    const d = new FileDeliverer({ transport: t });
    expect(await d.deliver(target, { url: 'https://pf/data.csv' })).toBe('attachment');
    expect(t.sendFile).toHaveBeenCalledOnce();
  });
});

describe('FileDeliverer：大于阈值发链接', () => {
  it('已知 12MB → 不下载，直接发链接', async () => {
    const t = stubTransport({ sizeOf: vi.fn(async () => 12 * MB) });
    const d = new FileDeliverer({ transport: t });
    expect(await d.deliver(target, { url: 'https://pf/big.zip', name: 'big.zip' })).toBe('link');
    expect(t.download).not.toHaveBeenCalled();
    expect(vi.mocked(t.sendText).mock.calls[0]?.[0].text).toContain('https://pf/big.zip');
    expect(vi.mocked(t.sendText).mock.calls[0]?.[0].text).toContain('12.0MB');
  });

  it('恰好 10MB 按链接处理（边界）', async () => {
    const t = stubTransport({ sizeOf: vi.fn(async () => FILE_THRESHOLD_BYTES) });
    const d = new FileDeliverer({ transport: t });
    expect(await d.deliver(target, { url: 'https://pf/edge.bin' })).toBe('link');
    expect(t.download).not.toHaveBeenCalled();
  });

  it('下载时才发现超限 → 回退链接，不落附件', async () => {
    const t = stubTransport({
      download: vi.fn(async () => {
        throw new FileTooLargeError('too big');
      }),
    });
    const d = new FileDeliverer({ transport: t });
    expect(await d.deliver(target, { url: 'https://pf/huge.bin', name: 'huge.bin' })).toBe('link');
    expect(t.upload).not.toHaveBeenCalled();
    expect(t.sendText).toHaveBeenCalledOnce();
  });
});

describe('FileDeliverer：降级与失败回退', () => {
  it('只有路径（链接映射未落地）→ 降级提示', async () => {
    const t = stubTransport();
    const d = new FileDeliverer({ transport: t });
    expect(await d.deliver(target, { path: '/workspace/out/report.docx', name: 'report.docx' })).toBe('degraded');
    expect(vi.mocked(t.sendText).mock.calls[0]?.[0].text).toBe('文件已生成，路径 /workspace/out/report.docx');
  });

  it('上传失败 → 回退链接，不静默', async () => {
    const t = stubTransport({
      upload: vi.fn(async () => {
        throw new Error('media upload 500');
      }),
    });
    const log = vi.fn();
    const d = new FileDeliverer({ transport: t, log });
    expect(await d.deliver(target, { url: 'https://pf/a.pdf', name: 'a.pdf' })).toBe('link');
    expect(t.sendText).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
  });

  it('sizeOf 抛错当作未知大小，继续尝试下载', async () => {
    const t = stubTransport({
      sizeOf: vi.fn(async () => {
        throw new Error('HEAD 405');
      }),
    });
    const d = new FileDeliverer({ transport: t });
    expect(await d.deliver(target, { url: 'https://pf/a.pdf', name: 'a.pdf' })).toBe('attachment');
  });
});

describe('createMatrixMediaTransport', () => {
  it('mxc 转媒体库下载地址，带 AS token', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'application/pdf', 'content-length': '3' },
      });
    }) as unknown as typeof fetch;

    const t = createMatrixMediaTransport({
      baseUrl: 'http://hs:8008/',
      asToken: 'tok',
      serverName: 'hs',
      senderLocalpart: 'dsh-pilot',
      fetch: fakeFetch,
    });
    const out = await t.download('mxc://hs/media-1', 10);
    expect(out.size).toBe(3);
    expect(calls[0]?.url).toBe('http://hs:8008/_matrix/media/v3/download/hs/media-1');
    expect((calls[0]?.init?.headers as Record<string, string>)['Authorization']).toBe('Bearer tok');
  });

  it('外部 HTTP 链接默认拒绝，且不会把 AS token 发出去', async () => {
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response('x', { status: 200 });
    }) as unknown as typeof fetch;
    const t = createMatrixMediaTransport({
      baseUrl: 'http://hs',
      asToken: 'tok',
      serverName: 'hs',
      senderLocalpart: 'dsh-pilot',
      fetch: fakeFetch,
    });
    await expect(t.download('https://evil.example/steal', 10)).rejects.toThrow(/白名单/);
    expect(calls).toHaveLength(0);
  });

  it('白名单外链：不带 Authorization，只按普通 GET 下载', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response('ok', { status: 200, headers: { 'content-length': '2' } });
    }) as unknown as typeof fetch;
    const t = createMatrixMediaTransport({
      baseUrl: 'http://hs',
      asToken: 'tok',
      serverName: 'hs',
      senderLocalpart: 'dsh-pilot',
      fetch: fakeFetch,
      externalHostAllowlist: ['files.internal:8080'],
    });
    await t.download('http://files.internal:8080/a.pdf', 10);
    expect(calls[0]?.url).toBe('http://files.internal:8080/a.pdf');
    expect((calls[0]?.init?.headers as Record<string, string>)['Authorization']).toBeUndefined();
  });

  it('content-length 超限直接拒绝，不读 body', async () => {
    const fakeFetch = (async () =>
      new Response('x', { status: 200, headers: { 'content-length': '20' } })) as unknown as typeof fetch;
    const t = createMatrixMediaTransport({
      baseUrl: 'http://hs',
      asToken: 'tok',
      serverName: 'hs',
      senderLocalpart: 'dsh-p',
      fetch: fakeFetch,
    });
    await expect(t.download('mxc://hs/x', 10)).rejects.toBeInstanceOf(FileTooLargeError);
  });

  it('流式读取累计超限也会中断', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(6));
        controller.enqueue(new Uint8Array(6));
        controller.close();
      },
    });
    const fakeFetch = (async () =>
      new Response(stream, { status: 200, headers: { 'content-type': 'application/octet-stream' } })) as unknown as typeof fetch;
    const t = createMatrixMediaTransport({
      baseUrl: 'http://hs',
      asToken: 'tok',
      serverName: 'hs',
      senderLocalpart: 'dsh-p',
      fetch: fakeFetch,
    });
    await expect(t.download('mxc://hs/x', 10)).rejects.toBeInstanceOf(FileTooLargeError);
  });

  it('上传带 filename 与 user_id，返回 content_uri', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response(JSON.stringify({ content_uri: 'mxc://hs/up-1' }), { status: 200 });
    }) as unknown as typeof fetch;
    const t = createMatrixMediaTransport({
      baseUrl: 'http://hs',
      asToken: 'tok',
      serverName: 'hs',
      senderLocalpart: 'dsh-pilot',
      fetch: fakeFetch,
    });
    const mxc = await t.upload({ data: new Uint8Array([1]), name: 'a b.pdf', mime: 'application/pdf' });
    expect(mxc).toBe('mxc://hs/up-1');
    expect(calls[0]?.url).toContain('/_matrix/media/v3/upload?');
    expect(calls[0]?.url).toContain('filename=a+b.pdf');
    expect(calls[0]?.url).toContain('user_id=%40dsh-pilot%3Ahs');
    expect(calls[0]?.init?.method).toBe('POST');
  });

  it('图片用 m.image，非图片用 m.file，线程关系保留', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const urls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      urls.push(String(input));
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const t = createMatrixMediaTransport({
      baseUrl: 'http://hs',
      asToken: 'tok',
      serverName: 'hs',
      senderLocalpart: 'dsh-pilot',
      fetch: fakeFetch,
    });

    await t.sendFile({
      target: { ...target, threadRoot: '$root' },
      mxc: 'mxc://hs/i',
      name: 'x.png',
      size: 10,
      mime: 'image/png',
    });
    await t.sendFile({ target, mxc: 'mxc://hs/d', name: 'a.pdf', size: 20, mime: 'application/pdf' });

    expect(bodies[0]?.['msgtype']).toBe('m.image');
    expect(bodies[0]?.['info']).toEqual({ size: 10, mimetype: 'image/png' });
    expect(bodies[0]?.['m.relates_to']).toEqual({ rel_type: 'm.thread', event_id: '$root' });
    expect(bodies[1]?.['msgtype']).toBe('m.file');
    expect(urls[0]).toContain('user_id=%40dsh-pilot%3Ahs');
    expect(urls[0]).toContain('/send/m.room.message/');
  });

  it('formatBytes 口径', () => {
    expect(formatBytes(900)).toBe('900B');
    expect(formatBytes(1536)).toBe('1.5KB');
    expect(formatBytes(10 * MB)).toBe('10.0MB');
  });
});

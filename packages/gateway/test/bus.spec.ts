import { describe, expect, it } from 'vitest';
import { buildInboundEnvelope, inboundSubject, publishHeaders, type Publisher } from '../src/bus.js';

describe('subject', () => {
  it('前缀与 domain 固定', () => {
    expect(inboundSubject('dsh.org', 'corp')).toBe('dsh.org.corp.business.im-inbound');
  });

  it('前缀可配置', () => {
    expect(inboundSubject('dsh.test', 'org-a')).toBe('dsh.test.org-a.business.im-inbound');
  });
});

describe('信封', () => {
  const input = {
    orgId: 'corp',
    eventId: '$evt1',
    traceId: 'trace-1',
    sessionId: 'im-dm-abc',
    userId: 'u-123',
    agentId: 'dsh-pilot',
    roomId: '!room:x',
    threadRoot: '$evt1',
    senderMxid: '@u-123:192.168.66.10',
    text: '你好',
    occurredAt: Date.parse('2026-12-06T00:00:00Z'),
    ttlSeconds: 300,
  };

  it('agent 维度只放 subjectRef，不进 subject', () => {
    const env = buildInboundEnvelope(input);
    expect(env.subjectRef).toBe('agent:dsh-pilot');
    expect(env.eventId).toBe('$evt1');
    expect(env.kind).toBe('im.inbound');
    expect(env.schemaVersion).toBe('1.0');
  });

  it('deadline = occurredAt + ttl', () => {
    const env = buildInboundEnvelope(input);
    expect(env.occurredAt).toBe('2026-12-06T00:00:00.000Z');
    expect(env.deadline).toBe('2026-12-06T00:05:00.000Z');
  });

  it('没有附件时不带 attachments 字段', () => {
    const env = buildInboundEnvelope(input);
    expect('attachments' in env).toBe(false);
  });

  it('有附件时保序保留', () => {
    const env = buildInboundEnvelope({
      ...input,
      attachments: [
        { mxc: 'mxc://a/1', name: 'a.png', size: 10, mime: 'image/png' },
        { mxc: 'mxc://a/2' },
      ],
    });
    expect(env.attachments).toHaveLength(2);
    expect(env.attachments?.[0]?.mxc).toBe('mxc://a/1');
  });
});

describe('发布头', () => {
  it('msg id 与 TTL 秒', () => {
    expect(publishHeaders({ msgId: '$evt1', ttlSeconds: 300 })).toEqual({
      'Nats-Msg-Id': '$evt1',
      'Nats-TTL': '300s',
    });
  });

  it('TTL 至少 1 秒', () => {
    expect(publishHeaders({ msgId: 'x', ttlSeconds: 0 })['Nats-TTL']).toBe('1s');
  });
});

describe('Publisher 接口可注入', () => {
  it('假 publisher 能收到 subject 与头', async () => {
    const calls: Array<{ subject: string; headers: Record<string, string> }> = [];
    const fake: Publisher = {
      async publish(subject, _data, options) {
        calls.push({ subject, headers: publishHeaders(options) });
      },
      async close() {},
    };
    await fake.publish(inboundSubject('dsh.org', 'corp'), new Uint8Array(), { msgId: 'm1', ttlSeconds: 60 });
    expect(calls[0]?.subject).toBe('dsh.org.corp.business.im-inbound');
    expect(calls[0]?.headers['Nats-Msg-Id']).toBe('m1');
  });
});

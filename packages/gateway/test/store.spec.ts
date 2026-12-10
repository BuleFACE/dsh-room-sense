import { describe, expect, it } from 'vitest';
import { buildSchemaSql, createMemoryStore, createPgStore, sessionMapKey } from '../src/store.js';

describe('幂等', () => {
  it('首次 true，重复 false', async () => {
    const s = createMemoryStore();
    expect(await s.markProcessed({ eventId: '$e1', roomId: '!r', senderMxid: '@a:x' })).toBe(true);
    expect(await s.markProcessed({ eventId: '$e1', roomId: '!r', senderMxid: '@a:x' })).toBe(false);
  });

  it('不同事件互不影响', async () => {
    const s = createMemoryStore();
    await s.markProcessed({ eventId: '$e1', roomId: '!r', senderMxid: '@a:x' });
    expect(await s.markProcessed({ eventId: '$e2', roomId: '!r', senderMxid: '@a:x' })).toBe(true);
  });
});

describe('会话映射', () => {
  it('同一个键取回同一行', async () => {
    const s = createMemoryStore();
    const key = sessionMapKey('dsh-pilot', '!r:x', '$root', 'u-1');
    await s.putSession({
      mapKey: key,
      sessionId: 'im-th-abc',
      agentId: 'dsh-pilot',
      roomId: '!r:x',
      threadRoot: '$root',
      userId: 'u-1',
    });
    expect((await s.getSession(key))?.sessionId).toBe('im-th-abc');
  });

  it('没有映射返回 null', async () => {
    const s = createMemoryStore();
    expect(await s.getSession('nope')).toBeNull();
  });

  it('键包含四个维度且顺序固定', () => {
    expect(sessionMapKey('a', 'r', 't', 'u')).toBe('a|r|t|u');
  });
});

describe('出站游标', () => {
  it('默认 0，可自增', async () => {
    const s = createMemoryStore();
    expect(await s.getCursor('im-dm-1')).toBe(0);
    await s.setCursor('im-dm-1', 42);
    expect(await s.getCursor('im-dm-1')).toBe(42);
  });
});

describe('PG 实现的安全边界', () => {
  it('非法 schema 名拒绝连接', async () => {
    await expect(createPgStore('postgres://x', 'bad;drop')).rejects.toThrow(/schema/);
  });
});

describe('建表脚本', () => {
  it('schema.sql 里没有残留默认 schema 名，且目标 schema 被替换', () => {
    const sql = buildSchemaSql('tenant_a');
    expect(sql).toContain('CREATE SCHEMA IF NOT EXISTS tenant_a');
    expect(sql).toContain('tenant_a.processed_events');
    expect(sql).not.toContain('matrix_gw');
  });
});

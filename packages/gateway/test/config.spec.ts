import { describe, expect, it } from 'vitest';
import { describeConfig, loadConfig } from '../src/config.js';

const base = {
  MATRIX_SERVER_NAME: '192.168.66.10',
  MATRIX_AS_TOKEN: 'as-token-value',
  MATRIX_HS_TOKEN: 'hs-token-value',
  PLATFORM_INTERNAL_TOKEN: 'platform-token',
  C7_INTERNAL_TOKEN: 'c7-token',
  GW_PG_URL: 'postgres://dsh:pw@postgres:5432/dsh?sslmode=disable',
};

describe('fail-closed', () => {
  it('缺 MATRIX_SERVER_NAME 直接抛', () => {
    const env = { ...base } as Record<string, string>;
    delete env['MATRIX_SERVER_NAME'];
    expect(() => loadConfig(env)).toThrow(/MATRIX_SERVER_NAME/);
  });

  it('缺 AS token 直接抛', () => {
    const env = { ...base } as Record<string, string>;
    delete env['MATRIX_AS_TOKEN'];
    expect(() => loadConfig(env)).toThrow(/MATRIX_AS_TOKEN/);
  });

  it('缺 C7 token 直接抛（不允许降级）', () => {
    const env = { ...base } as Record<string, string>;
    delete env['C7_INTERNAL_TOKEN'];
    expect(() => loadConfig(env)).toThrow(/C7_INTERNAL_TOKEN/);
  });

  it('缺 PG 直接抛', () => {
    const env = { ...base } as Record<string, string>;
    delete env['GW_PG_URL'];
    expect(() => loadConfig(env)).toThrow(/GW_PG_URL/);
  });
});

describe('默认值与覆盖', () => {
  it('最小配置能起来，默认前缀 dsh.org', () => {
    const c = loadConfig(base);
    expect(c.bus.eventPrefix).toBe('dsh.org');
    expect(c.bus.orgId).toBe('corp');
    expect(c.http.port).toBe(9000);
    expect(c.behavior.shortWindow).toEqual({ min: 600, mode: 750, max: 1200 });
  });

  it('环境变量覆盖前缀与端口', () => {
    const c = loadConfig({ ...base, DSH_EVENT_PREFIX: 'dsh.test', GATEWAY_PORT: '9100' });
    expect(c.bus.eventPrefix).toBe('dsh.test');
    expect(c.http.port).toBe(9100);
  });

  it('短窗区间非法时报错', () => {
    expect(() => loadConfig({ ...base, SHORT_WINDOW_MODE_MS: '2000' })).toThrow(/min<=mode<=max/);
  });
});

describe('agents', () => {
  it('未配置时给一个默认 agent，preset 为空串', () => {
    const c = loadConfig(base);
    expect(c.agents).toHaveLength(1);
    expect(c.agents[0]?.id).toBe('dsh-pilot');
    expect(c.agents[0]?.preset).toBe('');
  });

  it('GW_AGENTS 正常解析', () => {
    const agents = [{ id: 'dsh-a', localpart: 'dsh-a', displayName: '小A', preset: '', rooms: ['!r1:x'] }];
    const c = loadConfig({ ...base, GW_AGENTS: JSON.stringify(agents) });
    expect(c.agents[0]?.displayName).toBe('小A');
    expect(c.agents[0]?.trigger).toEqual(['mention', 'dm']);
  });

  it('非法 JSON 报错', () => {
    expect(() => loadConfig({ ...base, GW_AGENTS: '{oops' })).toThrow(/GW_AGENTS/);
  });

  it('localpart 非法报错', () => {
    const agents = [{ id: 'bad', localpart: 'has space' }];
    expect(() => loadConfig({ ...base, GW_AGENTS: JSON.stringify(agents) })).toThrow(/localpart/);
  });

  it('id 重复报错', () => {
    const agents = [{ id: 'x', localpart: 'dsh-x' }, { id: 'x', localpart: 'dsh-y' }];
    expect(() => loadConfig({ ...base, GW_AGENTS: JSON.stringify(agents) })).toThrow(/重复/);
  });

  it('localpart 必须落在 @dsh-* 命名空间', () => {
    const agents = [{ id: 'alice', localpart: 'alice' }];
    expect(() => loadConfig({ ...base, GW_AGENTS: JSON.stringify(agents) })).toThrow(/localpart/);
  });
});

describe('出站模式 OUTBOUND_MODE', () => {
  it('未设置时默认 ndjson', () => {
    const c = loadConfig(base);
    expect(c.platform.outboundMode).toBe('ndjson');
  });

  it('显式设置 c7 时解析为 c7', () => {
    const c = loadConfig({ ...base, OUTBOUND_MODE: 'c7' });
    expect(c.platform.outboundMode).toBe('c7');
  });

  it('值带前后空格时 trim 后判定', () => {
    const c = loadConfig({ ...base, OUTBOUND_MODE: ' ndjson ' });
    expect(c.platform.outboundMode).toBe('ndjson');
  });

  it.each(['C7', 'sse', '1'])('非法值 %s fail-closed 抛错，报错带变量名', (bad) => {
    const env = { ...base, OUTBOUND_MODE: bad } as Record<string, string>;
    expect(() => loadConfig(env)).toThrow(/OUTBOUND_MODE/);
  });
});

describe('日志脱敏', () => {
  it('describeConfig 不包含任何 token', () => {
    const text = JSON.stringify(describeConfig(loadConfig(base)));
    expect(text).not.toContain('as-token-value');
    expect(text).not.toContain('hs-token-value');
    expect(text).not.toContain('platform-token');
    expect(text).not.toContain('c7-token');
  });

  it('describeConfig 透出出站模式且不含 token 明文', () => {
    const c = loadConfig({ ...base, OUTBOUND_MODE: 'c7' });
    const view = describeConfig(c);
    expect((view.platform as Record<string, unknown>).outboundMode).toBe('c7');
    const text = JSON.stringify(view);
    expect(text).not.toContain('c7-token');
    expect(text).not.toContain('platform-token');
  });
});

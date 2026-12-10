/**
 * 网关配置。
 *
 * 所有值来自环境变量；缺关键项时 fail-closed 拒绝启动（不降级放行）。
 */
export interface GatewayConfig {
  readonly matrix: {
    readonly homeserverUrl: string;
    readonly serverName: string;
    readonly asToken: string;
    readonly hsToken: string;
    readonly senderLocalpart: string;
  };
  readonly http: { readonly host: string; readonly port: number };
  readonly bus: {
    readonly natsUrl: string;
    /** 四个共享点共用这一个前缀：publish、stream subjects、consumer filter、建流脚本。 */
    readonly eventPrefix: string;
    readonly orgId: string;
    readonly inboundTtlSeconds: number;
  };
  readonly platform: {
    readonly baseUrl: string;
    readonly internalToken: string;
    readonly c7Token: string;
    readonly c7OrgId: string;
    /** 出站模式：ndjson 走原 platform.turn 链路；c7 走 AG-UI 投影。默认 ndjson。 */
    readonly outboundMode: 'ndjson' | 'c7';
  };
  readonly pg: { readonly url: string; readonly schema: string };
  readonly behavior: {
    readonly shortWindow: { readonly min: number; readonly mode: number; readonly max: number };
    readonly hardCap: { readonly min: number; readonly max: number };
    readonly maxPerBucket: number;
    readonly waitMedianMs: number;
    readonly waitSigma: number;
    readonly waitClampMinMs: number;
    readonly waitClampMaxMs: number;
  };
  readonly agents: readonly AgentSpec[];
}

export interface AgentSpec {
  readonly id: string;
  readonly localpart: string;
  readonly displayName: string;
  /** 允许空串：preset 未定时不影响链路打通，调用平台时省略。 */
  readonly preset: string;
  readonly avatar?: string;
  readonly rooms: readonly string[];
  readonly trigger: readonly ('mention' | 'dm')[];
  readonly concurrency: number;
}

const LOCALPART = /^dsh-[a-z0-9._=-]{1,60}$/;

function read(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = read(env, key);
  if (!value) throw new Error(`缺少必填环境变量 ${key}（fail-closed，不降级启动）`);
  return value;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = read(env, key);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`环境变量 ${key} 不是数字：${raw}`);
  return value;
}

function parseOutboundMode(env: NodeJS.ProcessEnv, key: string): 'ndjson' | 'c7' {
  const raw = read(env, key);
  if (!raw) return 'ndjson';
  if (raw === 'ndjson' || raw === 'c7') return raw;
  throw new Error(`环境变量 ${key} 非法：${raw}（允许值：ndjson、c7，fail-closed，不降级启动）`);
}

function parseAgent(raw: unknown, index: number): AgentSpec {
  if (!raw || typeof raw !== 'object') throw new Error(`agents[${index}] 不是对象`);
  const o = raw as Record<string, unknown>;
  const id = String(o['id'] ?? '');
  const localpart = String(o['localpart'] ?? id);
  if (!id) throw new Error(`agents[${index}] 缺 id`);
  if (!LOCALPART.test(localpart)) throw new Error(`agents[${index}].localpart 非法：${localpart}`);

  const rooms = Array.isArray(o['rooms']) ? o['rooms'].map(String) : [];
  const triggerRaw = Array.isArray(o['trigger']) ? o['trigger'].map(String) : ['mention', 'dm'];
  const trigger = triggerRaw.filter((t): t is 'mention' | 'dm' => t === 'mention' || t === 'dm');
  if (trigger.length === 0) throw new Error(`agents[${index}].trigger 必须含 mention 或 dm`);

  const preset = typeof o['preset'] === 'string' ? o['preset'].trim() : '';
  const avatar = typeof o['avatar'] === 'string' && o['avatar'] ? o['avatar'] : undefined;

  return {
    id,
    localpart,
    displayName: typeof o['displayName'] === 'string' && o['displayName'] ? o['displayName'] : localpart,
    preset,
    ...(avatar ? { avatar } : {}),
    rooms,
    trigger,
    concurrency: Number.isFinite(Number(o['concurrency'])) ? Math.max(1, Number(o['concurrency'])) : 2,
  };
}

function parseAgents(env: NodeJS.ProcessEnv, orgId: string): readonly AgentSpec[] {
  const raw = read(env, 'GW_AGENTS');
  if (!raw) {
    return [
      {
        id: 'dsh-pilot',
        localpart: 'dsh-pilot',
        displayName: '小豆',
        preset: '',
        rooms: [],
        trigger: ['mention', 'dm'],
        concurrency: 2,
      },
    ];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`GW_AGENTS 不是合法 JSON：${(err as Error).message}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('GW_AGENTS 必须是非空数组');
  const agents = parsed.map(parseAgent);
  const seen = new Set<string>();
  for (const a of agents) {
    if (seen.has(a.id)) throw new Error(`代理 id 重复：${a.id}`);
    seen.add(a.id);
  }
  void orgId;
  return agents;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const bus = {
    natsUrl: read(env, 'NATS_URL') ?? 'nats://nats:4222',
    eventPrefix: read(env, 'DSH_EVENT_PREFIX') ?? 'dsh.org',
    orgId: read(env, 'DSH_ORG_ID') ?? 'corp',
    inboundTtlSeconds: num(env, 'INBOUND_TTL_SECONDS', 300),
  };

  const config: GatewayConfig = {
    matrix: {
      homeserverUrl: read(env, 'MATRIX_HS_URL') ?? 'http://matrix-synapse:8008',
      serverName: required(env, 'MATRIX_SERVER_NAME'),
      asToken: required(env, 'MATRIX_AS_TOKEN'),
      hsToken: required(env, 'MATRIX_HS_TOKEN'),
      senderLocalpart: read(env, 'MATRIX_SENDER_LOCALPART') ?? 'dsh-gateway',
    },
    http: {
      host: read(env, 'GATEWAY_HOST') ?? '0.0.0.0',
      port: num(env, 'GATEWAY_PORT', 9000),
    },
    bus,
    platform: {
      baseUrl: read(env, 'PLATFORM_URL') ?? 'http://platform-core:3100',
      internalToken: required(env, 'PLATFORM_INTERNAL_TOKEN'),
      c7Token: required(env, 'C7_INTERNAL_TOKEN'),
      c7OrgId: read(env, 'C7_ORG_ID') ?? bus.orgId,
      outboundMode: parseOutboundMode(env, 'OUTBOUND_MODE'),
    },
    pg: {
      url: required(env, 'GW_PG_URL'),
      schema: read(env, 'GW_PG_SCHEMA') ?? 'matrix_gw',
    },
    behavior: {
      shortWindow: {
        min: num(env, 'SHORT_WINDOW_MIN_MS', 600),
        mode: num(env, 'SHORT_WINDOW_MODE_MS', 750),
        max: num(env, 'SHORT_WINDOW_MAX_MS', 1200),
      },
      hardCap: {
        min: num(env, 'HARD_CAP_MIN_MS', 12_000),
        max: num(env, 'HARD_CAP_MAX_MS', 18_000),
      },
      maxPerBucket: num(env, 'MAX_PER_BUCKET', 20),
      waitMedianMs: num(env, 'WAIT_MEDIAN_MS', 80_000),
      waitSigma: num(env, 'WAIT_SIGMA', 0.45),
      waitClampMinMs: num(env, 'WAIT_CLAMP_MIN_MS', 45_000),
      waitClampMaxMs: num(env, 'WAIT_CLAMP_MAX_MS', 150_000),
    },
    agents: parseAgents(env, bus.orgId),
  };

  const w = config.behavior.shortWindow;
  if (!(w.min <= w.mode && w.mode <= w.max)) throw new Error('短窗参数必须满足 min<=mode<=max');
  if (config.behavior.hardCap.min > config.behavior.hardCap.max) throw new Error('硬顶区间颠倒');
  if (config.bus.inboundTtlSeconds <= 0) throw new Error('INBOUND_TTL_SECONDS 必须为正');

  return config;
}

/** 日志用的脱敏快照：token 一律不出现。 */
export function describeConfig(config: GatewayConfig): Record<string, unknown> {
  return {
    matrix: { homeserverUrl: config.matrix.homeserverUrl, serverName: config.matrix.serverName },
    http: config.http,
    bus: config.bus,
    platform: {
      baseUrl: config.platform.baseUrl,
      outboundMode: config.platform.outboundMode,
      c7OrgId: config.platform.c7OrgId,
    },
    agents: config.agents.map((a) => ({ id: a.id, localpart: a.localpart, preset: a.preset || '(unset)' })),
  };
}

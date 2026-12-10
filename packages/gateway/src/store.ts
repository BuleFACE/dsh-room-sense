import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/** 会话映射行；mapKey = agentId|roomId|threadRoot|userId。 */
export interface SessionRow {
  readonly mapKey: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly roomId: string;
  readonly threadRoot: string;
  readonly userId: string;
}

export interface AuditEntry {
  readonly traceId: string;
  readonly matrixEvent?: string;
  readonly sessionId?: string;
  readonly agentId: string;
  readonly roomId: string;
  readonly senderMxid: string;
  readonly action: string;
  readonly detail?: Record<string, unknown>;
}

export interface Store {
  /** 返回 true 表示首次见到；false 表示重复投递。 */
  markProcessed(input: { eventId: string; roomId: string; senderMxid: string }): Promise<boolean>;
  /** 只查不写，用于"先检查后执行"的幂等（例如 im-bridge 的 run 收据）。 */
  hasProcessed(eventId: string): Promise<boolean>;
  getSession(mapKey: string): Promise<SessionRow | null>;
  putSession(row: SessionRow): Promise<void>;
  getCursor(sessionId: string): Promise<number>;
  setCursor(sessionId: string, cursor: number): Promise<void>;
  writeAudit(entry: AuditEntry): Promise<void>;
  /** 仅内存实现提供，测试与本地排查用。 */
  listAudit?(): Promise<readonly AuditEntry[]>;
  close(): Promise<void>;
}

/** 会话键：同一 (agent, room, thread, user) 复用同一个 DSH session。 */
export function sessionMapKey(agentId: string, roomId: string, threadRoot: string, userId: string): string {
  return [agentId, roomId, threadRoot, userId].join('|');
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;

/** 读 schema.sql 并把默认 schema 名换成目标值（schema 已过白名单校验，可安全替换）。 */
export function buildSchemaSql(schema: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(join(here, 'schema.sql'), 'utf8').replaceAll('matrix_gw', schema);
}

export function createMemoryStore(): Store {
  const processed = new Set<string>();
  const sessions = new Map<string, SessionRow>();
  const cursors = new Map<string, number>();
  const audit: AuditEntry[] = [];
  return {
    async markProcessed({ eventId }) {
      if (processed.has(eventId)) return false;
      processed.add(eventId);
      return true;
    },
    async hasProcessed(eventId) {
      return processed.has(eventId);
    },
    async getSession(mapKey) {
      return sessions.get(mapKey) ?? null;
    },
    async putSession(row) {
      sessions.set(row.mapKey, row);
    },
    async getCursor(sessionId) {
      return cursors.get(sessionId) ?? 0;
    },
    async setCursor(sessionId, cursor) {
      cursors.set(sessionId, cursor);
    },
    async writeAudit(entry) {
      audit.push(entry);
    },
    async listAudit() {
      return audit;
    },
    async close() {},
  };
}

export async function createPgStore(url: string, schema = 'matrix_gw'): Promise<Store> {
  if (!SCHEMA_NAME.test(schema)) throw new Error(`非法 schema 名：${schema}`);
  const pool = new pg.Pool({ connectionString: url, max: 8 });

  // 建表是幂等 DDL（IF NOT EXISTS），启动即自检，避免首条消息才发现缺表。
  try {
    await pool.query(buildSchemaSql(schema));
  } catch (err) {
    await pool.end();
    throw err;
  }

  return {
    async markProcessed({ eventId, roomId, senderMxid }) {
      const res = await pool.query(
        `INSERT INTO ${schema}.processed_events (event_id, room_id, sender_mxid)
         VALUES ($1, $2, $3)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [eventId, roomId, senderMxid],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async hasProcessed(eventId) {
      const res = await pool.query(`SELECT 1 FROM ${schema}.processed_events WHERE event_id = $1`, [eventId]);
      return (res.rowCount ?? 0) > 0;
    },

    async getSession(mapKey) {
      const res = await pool.query(
        `SELECT map_key, session_id, agent_id, room_id, thread_root, user_id
           FROM ${schema}.session_map WHERE map_key = $1`,
        [mapKey],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        mapKey: row.map_key,
        sessionId: row.session_id,
        agentId: row.agent_id,
        roomId: row.room_id,
        threadRoot: row.thread_root,
        userId: row.user_id,
      };
    },

    async putSession(row) {
      await pool.query(
        `INSERT INTO ${schema}.session_map (map_key, session_id, agent_id, room_id, thread_root, user_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (map_key) DO UPDATE
           SET session_id = EXCLUDED.session_id, updated_at = now()`,
        [row.mapKey, row.sessionId, row.agentId, row.roomId, row.threadRoot, row.userId],
      );
    },

    async getCursor(sessionId) {
      const res = await pool.query(`SELECT cursor FROM ${schema}.outbound_cursor WHERE session_id = $1`, [sessionId]);
      return Number(res.rows[0]?.cursor ?? 0);
    },

    async setCursor(sessionId, cursor) {
      await pool.query(
        `INSERT INTO ${schema}.outbound_cursor (session_id, cursor, updated_at)
         VALUES ($1, $2, now())
         ON CONFLICT (session_id) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = now()`,
        [sessionId, cursor],
      );
    },

    async writeAudit(entry) {
      await pool.query(
        `INSERT INTO ${schema}.audit_log
           (trace_id, matrix_event, session_id, agent_id, room_id, sender_mxid, action, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [
          entry.traceId,
          entry.matrixEvent ?? null,
          entry.sessionId ?? null,
          entry.agentId,
          entry.roomId,
          entry.senderMxid,
          entry.action,
          JSON.stringify(entry.detail ?? {}),
        ],
      );
    },

    async close() {
      await pool.end();
    },
  };
}

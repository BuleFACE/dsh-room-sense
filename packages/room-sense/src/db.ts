import type { Pool } from 'pg';
import { readFileSync } from 'node:fs';

export const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
export interface Sql {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    args?: unknown[],
  ): Promise<{ rows: T[] }>;
}
export interface Database {
  transaction<T>(work: (tx: Sql) => Promise<T>): Promise<T>;
}

export function postgres(pool: Pool): Database {
  return {
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const value = await work(client);
        await client.query('COMMIT');
        return value;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    },
  };
}

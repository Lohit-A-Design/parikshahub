import pg from 'pg';
import { config } from './config.js';

// numeric -> JS number (marks are small decimals; we round explicitly where it matters)
pg.types.setTypeParser(1700, (v) => Number(v));
// date -> keep as 'YYYY-MM-DD' string, no timezone surprises
pg.types.setTypeParser(1082, (v) => v);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: Number(process.env.DB_POOL ?? 10) });

export type Tx = pg.PoolClient;

/** Run fn inside one transaction. Everything that must agree (state + outbox) goes through here. */
export async function tx<T>(fn: (c: Tx) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export const q = <R extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []) => pool.query<R>(sql, params);

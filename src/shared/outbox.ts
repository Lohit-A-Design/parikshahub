import { pool, type Tx } from './db.js';
import { redis } from './redis.js';
import { envelope } from './bus.js';
import { log } from './trace.js';

/**
 * Transactional outbox. A service writes its state change AND the message it wants to send in the
 * same database transaction. A relay loop then copies unsent rows to Redis Streams. If the process
 * dies between the two, the row is still there and is sent on restart, so state and events can
 * never disagree. Sending twice is possible; every consumer de-duplicates by message id.
 */
export async function enqueue(c: Tx, schema: string, stream: string, type: string, data: unknown, v = 1) {
  const env = envelope(type, data, v);
  await c.query(
    `INSERT INTO ${schema}.outbox (id, stream, type, v, trace_id, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
    [env.id, stream, type, v, env.traceId, JSON.stringify(env)],
  );
  return env.id;
}

export function startRelay(schema: string) {
  const tick = async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query(
        `SELECT id, stream, payload FROM ${schema}.outbox WHERE published_at IS NULL ORDER BY seq LIMIT 1000 FOR UPDATE SKIP LOCKED`,
      );
      if (rows.length) {
        const p = redis.pipeline();
        for (const r of rows) p.xadd(r.stream, '*', 'env', JSON.stringify(r.payload));
        await p.exec();
        await c.query(`UPDATE ${schema}.outbox SET published_at = now() WHERE id = ANY($1)`, [rows.map((r) => r.id)]);
      }
      await c.query('COMMIT');
      return rows.length;
    } catch (e: any) {
      await c.query('ROLLBACK').catch(() => {});
      log('error', 'outbox relay error', { schema, error: String(e?.message ?? e) });
      return 0;
    } finally {
      c.release();
    }
  };
  (async () => {
    for (;;) {
      const n = await tick();
      if (n < 1000) await new Promise((r) => setTimeout(r, 100));
    }
  })();
}

/** Inbox: returns true the first time a consumer sees a message id, false on every redelivery. */
export async function firstTime(c: Tx, schema: string, consumer: string, messageId: string) {
  const r = await c.query(
    `INSERT INTO ${schema}.processed_messages (consumer, message_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
    [consumer, messageId],
  );
  return r.rowCount === 1;
}

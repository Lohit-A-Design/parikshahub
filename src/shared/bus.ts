import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { redis, newRedis } from './redis.js';
import { log, withTrace, currentTraceId } from './trace.js';
import { upcast } from '../domain/events.js';

/**
 * Message bus on Redis Streams.
 *
 *  - Events:  one stream per event type (ev:<type>). Every interested service has its own consumer
 *             group, so each service gets every event (fan-out) and keeps its own position.
 *  - Jobs:    one stream per work queue (job:<name>). One consumer group, many worker processes.
 *  - At-least-once: a message is XACKed only after the handler succeeds. If a worker dies, its
 *             unacked messages are reclaimed by another worker after `visibilityMs`.
 *  - Retries: failed messages go to a per-group delayed set with exponential back-off, then to a
 *             per-group retry stream (so a retry never re-delivers to other groups).
 *  - Dead letters: after `maxAttempts` the message goes to dlq:<group> and an alert is raised.
 *  - Priority: `streams` is read in order; a higher-priority stream is always drained first.
 */
export type Envelope<T = any> = {
  id: string;
  type: string;
  v: number;
  occurredAt: string;
  traceId: string;
  attempt?: number;
  _stream?: string;
  data: T;
};

export const envelope = <T>(type: string, data: T, v = 1): Envelope<T> => ({
  id: randomUUID(),
  type,
  v,
  occurredAt: new Date().toISOString(),
  traceId: currentTraceId(),
  data,
});

export async function publish(stream: string, env: Envelope) {
  await redis.xadd(stream, '*', 'env', JSON.stringify(env));
}

const MOVE_DUE = `
local items = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 100)
for _, m in ipairs(items) do
  redis.call('ZREM', KEYS[1], m)
  redis.call('XADD', KEYS[2], '*', 'env', m)
end
return #items`;

export type ConsumerOptions = {
  group: string;
  streams: string[];
  handler: (env: Envelope) => Promise<void>;
  maxAttempts?: number;
  visibilityMs?: number;
  batch?: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function deadLetter(group: string, env: unknown, error: string) {
  await redis.xadd(`dlq:${group}`, '*', 'env', JSON.stringify(env), 'error', error);
  await redis.xadd('alerts', '*', 'group', group, 'error', error, 'at', new Date().toISOString());
  log('error', 'message dead-lettered', { group, error });
}

export function startConsumer(opts: ConsumerOptions) {
  const { group, handler } = opts;
  const maxAttempts = opts.maxAttempts ?? 5;
  const visibilityMs = opts.visibilityMs ?? 30_000;
  const batch = opts.batch ?? 10;
  const retryStream = `retry:${group}`;
  const streams = [...opts.streams, retryStream];
  const me = `${os.hostname()}-${process.pid}`;
  const r = newRedis();
  let lastReclaim = 0;

  const handle = async (stream: string, id: string, fields: string[]) => {
    const raw = fields[1];
    let env: Envelope;
    try {
      env = JSON.parse(raw);
    } catch {
      await deadLetter(group, raw, 'unparseable message');
      await r.xack(stream, group, id);
      return;
    }
    env._stream ??= stream;
    try {
      await withTrace(env.traceId, () => handler(upcast(env)));
      await r.xack(stream, group, id);
    } catch (e: any) {
      const attempt = (env.attempt ?? 0) + 1;
      if (attempt >= maxAttempts) {
        await deadLetter(group, env, String(e?.message ?? e));
      } else {
        const delay = Math.min(60_000, 500 * 2 ** attempt);
        await r.zadd(`delayed:${group}`, Date.now() + delay, JSON.stringify({ ...env, attempt }));
        withTrace(env.traceId, () => log('warn', 'handler failed, will retry', { group, attempt, delay, error: String(e?.message ?? e) }));
      }
      await r.xack(stream, group, id);
    }
  };

  // Messages left pending by a dead worker are claimed and processed here.
  const reclaim = async () => {
    for (const s of streams) {
      const pending = (await r.xpending(s, group, 'IDLE', visibilityMs, '-', '+', 50)) as [string, string, number, number][];
      for (const [id, , , deliveries] of pending) {
        const claimed = (await r.xclaim(s, group, me, visibilityMs, id)) as [string, string[]][];
        for (const [cid, fields] of claimed) {
          if (!fields) { await r.xack(s, group, cid); continue; }
          if (deliveries >= maxAttempts) {
            await deadLetter(group, fields[1], `delivered ${deliveries} times without ack (worker keeps crashing?)`);
            await r.xack(s, group, cid);
          } else {
            await handle(s, cid, fields);
          }
        }
      }
    }
  };

  (async () => {
    for (const s of streams) {
      try {
        await r.xgroup('CREATE', s, group, '0', 'MKSTREAM');
      } catch (e: any) {
        if (!String(e.message).includes('BUSYGROUP')) throw e;
      }
    }
    log('info', 'consumer started', { group, streams });
    for (;;) {
      try {
        await r.eval(MOVE_DUE, 2, `delayed:${group}`, retryStream, Date.now());
        if (Date.now() - lastReclaim > Math.min(5000, visibilityMs)) {
          lastReclaim = Date.now();
          await reclaim();
        }
        let got = false;
        for (const s of streams) {
          const res = (await r.xreadgroup('GROUP', group, me, 'COUNT', batch, 'STREAMS', s, '>')) as [string, [string, string[]][]][] | null;
          if (res && res[0][1].length) {
            for (const [id, fields] of res[0][1]) await handle(s, id, fields);
            got = true;
            break; // go back to the top so higher-priority streams are checked first
          }
        }
        if (!got) await sleep(150);
      } catch (e: any) {
        log('error', 'consumer loop error', { group, error: String(e?.message ?? e) });
        await sleep(1000);
      }
    }
  })();
}

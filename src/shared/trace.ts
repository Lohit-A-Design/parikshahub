import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

// One trace id follows a request through HTTP calls, outbox rows, stream messages and worker jobs.
const store = new AsyncLocalStorage<{ traceId: string }>();

export const currentTraceId = () => store.getStore()?.traceId ?? 'no-trace';
export const withTrace = <T>(traceId: string | undefined, fn: () => T): T =>
  store.run({ traceId: traceId || randomUUID() }, fn);

export function log(level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}) {
  const line = { t: new Date().toISOString(), level, svc: process.env.ROLE ?? 'cli', traceId: currentTraceId(), msg, ...extra };
  (level === 'error' ? console.error : console.log)(JSON.stringify(line));
}

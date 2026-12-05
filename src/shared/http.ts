import express, { type Request, type Response, type NextFunction } from 'express';
import { withTrace, log, currentTraceId } from './trace.js';
import { pool } from './db.js';
import { redis } from './redis.js';

/** Express app with trace-id propagation, JSON errors and a health check. */
export function createApp(name: string) {
  const app = express();
  app.use((req, res, next) => {
    withTrace(req.header('x-trace-id'), () => {
      res.setHeader('x-trace-id', currentTraceId());
      next();
    });
  });
  app.use(express.json({ limit: '2mb' }));
  app.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      await redis.ping();
      res.json({ ok: true, service: name });
    } catch (e: any) {
      res.status(503).json({ ok: false, error: e.message });
    }
  });
  return app;
}

export function finish(app: express.Express, name: string, port: number) {
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    log('error', 'request failed', { error: String(err?.message ?? err) });
    res.status(err.status ?? 500).json({ error: err.expose ? err.message : 'internal error', traceId: currentTraceId() });
  });
  app.listen(port, () => log('info', `${name} listening`, { port }));
}

/** fetch with timeout + trace header, used for service-to-simulator calls. */
export async function call(url: string, init: RequestInit & { timeoutMs?: number } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 5000);
  try {
    return await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-trace-id': currentTraceId(), ...(init.headers ?? {}) },
    });
  } finally {
    clearTimeout(t);
  }
}

export const httpError = (status: number, message: string) => Object.assign(new Error(message), { status, expose: true });

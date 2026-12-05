import { createHmac, createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { config } from '../shared/config.js';
import { redis } from '../shared/redis.js';
import { getFaults, setFaults } from '../shared/faults.js';
import { setClock } from '../shared/clock.js';
import { issueToken } from '../shared/auth.js';
import { withTrace, log, currentTraceId } from '../shared/trace.js';
import { rng, OPTIONS, QUESTIONS, demoKey } from '../domain/demo.js';

/**
 * Fake outside world. Nothing here is "our" system: it only talks to the platform over HTTP,
 * exactly like the real gateway / hubs / vendors would, and can be told to misbehave via /faults.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* -------------------- payment gateway -------------------- */
const orderKey = (id: string) => `gw:order:${id}`;

async function sendCallback(order: Record<string, string>, orderId: string) {
  const body = { orderId, status: order.status, txnId: order.txnId };
  const json = JSON.stringify(body);
  const sig = createHmac('sha256', config.gatewaySecret).update(json).digest('hex');
  try {
    const r = await fetch(order.callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gateway-signature': sig }, body: json });
    log('info', 'gateway callback sent', { orderId, status: r.status });
  } catch (e: any) {
    log('warn', 'gateway callback failed', { orderId, error: e.message });
  }
}

function gateway(app: express.Express) {
  app.post('/gateway/orders', async (req, res) => {
    const { orderId, amount, reference, callbackUrl } = req.body;
    // Idempotent on orderId, like real gateways' merchant order ids.
    await redis.hsetnx(orderKey(orderId), 'status', 'CREATED');
    await redis.hset(orderKey(orderId), { amount, reference, callbackUrl });
    const f = await getFaults();
    if (f.gatewayCreateDelayMs) await sleep(f.gatewayCreateDelayMs); // order exists, but the caller times out
    res.json({ orderId, payUrl: `${config.urls.simulators}/gateway/orders/${orderId}/pay` });
  });

  app.get('/gateway/orders/:id', async (req, res) => {
    const o = await redis.hgetall(orderKey(req.params.id));
    if (!o.status) return res.json({ orderId: req.params.id, status: 'NOT_FOUND' });
    const f = await getFaults();
    let status = o.status === 'CREATED' ? 'PENDING' : o.status;
    if (status === 'SUCCESS' && f.gatewayStatusLagMs && Date.now() - Number(o.capturedAt) < f.gatewayStatusLagMs) status = 'PENDING';
    res.json({ orderId: req.params.id, status, txnId: o.txnId });
  });

  // The candidate "pays" on the gateway page.
  app.post('/gateway/orders/:id/pay', async (req, res) => {
    const id = req.params.id;
    const o = await redis.hgetall(orderKey(id));
    if (!o.status) return res.status(404).json({ error: 'no such order' });
    if (o.status === 'SUCCESS') return res.json({ orderId: id, status: 'SUCCESS', note: 'already paid; a gateway never captures one order twice' });
    const outcome = req.body?.outcome === 'fail' ? 'FAILED' : 'SUCCESS';
    if (outcome === 'SUCCESS') {
      // first capture wins atomically; count real captures per applicant for the invariant check
      if (await redis.hsetnx(orderKey(id), 'capturedAt', String(Date.now()))) {
        await redis.hset(orderKey(id), { status: 'SUCCESS', txnId: `TXN-${randomUUID().slice(0, 8)}` });
        await redis.hincrby('gw:captures', o.reference, 1);
      }
    } else await redis.hset(orderKey(id), { status: 'FAILED' });
    const order = await redis.hgetall(orderKey(id));
    const f = await getFaults();
    if (!f.gatewayDropCallbacks) {
      const n = 1 + (f.gatewayDuplicateCallbacks ?? 0);
      await Promise.all(Array.from({ length: n }, () => sendCallback(order, id))); // duplicates arrive concurrently
      if (f.gatewayLateCallbackMs) setTimeout(() => sendCallback(order, id), f.gatewayLateCallbackMs);
    }
    res.json({ orderId: id, status: order.status });
  });

  app.get('/gateway/ledger', async (_req, res) => {
    const captures = await redis.hgetall('gw:captures');
    const doubleCharged = Object.entries(captures).filter(([, n]) => Number(n) > 1).map(([r]) => r);
    res.json({ applicantsCharged: Object.keys(captures).length, doubleCharged });
  });
}

/* -------------------- scanning hub -------------------- */
const seedOf = (s: string) => createHash('sha256').update(s).digest().readUInt32LE(0);

/** A deterministic answer sheet: the same candidate always produces byte-identical "image" bytes. */
export function makeSheet(applicantId: string, shift: number, opts: { corrupt?: boolean; unreadable?: boolean } = {}) {
  if (opts.corrupt) return Buffer.from(`\x89PNG...not-a-sheet-${applicantId}`);
  const r = rng(seedOf(`${applicantId}:${shift}`));
  const key = demoKey(shift);
  const ability = 0.25 + r() * 0.6;
  const responses = Array.from({ length: QUESTIONS }, (_, i) => {
    if (r() < 0.12) return null;
    if (r() < ability) return key[i].correct[0];
    return OPTIONS[Math.floor(r() * 4)];
  });
  return Buffer.from(JSON.stringify({ sheetId: `S${shift}-${applicantId}`, applicantId, shift, machineReadable: !opts.unreadable, responses }));
}

function hub(app: express.Express) {
  app.post('/hub/upload', async (req, res) => {
    const { batchId, shift, hubId = 'hub01', limit, offset = 0, breakAfter, resend = false, corrupt = 0, unreadable = 0 } = req.body;
    const auth = { authorization: `Bearer ${issueToken({ sub: hubId, role: 'hub' })}`, 'x-trace-id': currentTraceId() };
    const roster: { applicant_id: string }[] = await (await fetch(`${config.urls.allocation}/roster?shift=${shift}`, { headers: auth })).json();
    const mine = roster.slice(offset, limit ? offset + limit : undefined).map((r) => r.applicant_id);
    await fetch(`${config.urls.scoring}/batches`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ batchId, shift, expected: mine.length }) });
    const have = new Set<string>(resend ? [] : (await (await fetch(`${config.urls.scoring}/batches/${batchId}`, { headers: auth })).json()).receivedIds ?? []);
    const todo = mine.filter((a) => !have.has(`S${shift}-${a}`));
    let uploaded = 0, duplicates = 0;
    const cap = breakAfter ?? Infinity;
    for (let i = 0; i < todo.length && uploaded < cap; i += 10) {
      const part = todo.slice(i, Math.min(i + 10, i + (cap - uploaded)));
      await Promise.all(part.map(async (a) => {
        const idx = mine.indexOf(a);
        const img = makeSheet(a, shift, { corrupt: idx < corrupt, unreadable: idx >= corrupt && idx < corrupt + unreadable });
        const r = await fetch(`${config.urls.scoring}/batches/${batchId}/sheets/S${shift}-${a}`, {
          method: 'PUT', headers: { ...auth, 'content-type': 'application/octet-stream', 'x-applicant-id': a, 'x-sha256': createHash('sha256').update(img).digest('hex') }, body: img,
        });
        const body = await r.json();
        if (body.duplicate) duplicates++;
      }));
      uploaded += part.length;
    }
    if (uploaded < todo.length) return res.json({ batchId, expected: mine.length, uploadedThisCall: uploaded, broken: true });
    const done = await (await fetch(`${config.urls.scoring}/batches/${batchId}/complete`, { method: 'POST', headers: auth })).json();
    res.json({ batchId, expected: mine.length, uploadedThisCall: uploaded, duplicatesSeenByServer: duplicates, complete: done });
  });
}

/* -------------------- SMS / WhatsApp / department endpoints -------------------- */
// The notification service is not built yet (see solution.md). These stubs exist so the faults are ready.
function vendors(app: express.Express) {
  app.post('/sms/send', async (req, res) => {
    const id = randomUUID();
    const dropped = Math.random() < 0.02; // silently drops ~2%, and still says "accepted"
    if (!dropped) await redis.hincrby('sms:delivered', `${req.body.to}:${req.body.dedupKey}`, 1);
    res.json({ accepted: true, messageId: id });
  });
  app.post('/whatsapp/send', async (req, res) => {
    await redis.hincrby('wa:delivered', `${req.body.to}:${req.body.dedupKey}`, 1);
    res.json({ accepted: true, messageId: randomUUID(), receipt: 'will arrive late' });
  });
  app.post('/department/:id/webhook', async (req, res) => {
    if (await redis.sismember('dept:down', req.params.id)) return res.status(503).json({ error: 'down' });
    await redis.rpush(`dept:${req.params.id}:received`, JSON.stringify(req.body));
    res.json({ ok: true });
  });
}

export function startSimulators() {
  const app = express();
  app.use((req, res, next) => withTrace(req.header('x-trace-id'), () => next()));
  app.use(express.json());
  app.get('/health', (_req, res) => res.json({ ok: true, service: 'simulators' }));
  app.get('/faults', async (_req, res) => res.json(await getFaults()));
  app.post('/faults', async (req, res) => {
    await setFaults(req.body ?? {});
    res.json(await getFaults());
  });
  app.post('/clock', async (req, res) => {
    await setClock(req.body?.at ?? null);
    res.json({ ok: true });
  });
  gateway(app);
  hub(app);
  vendors(app);
  app.listen(config.port, () => log('info', 'simulators listening', { port: config.port }));
}

import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { createApp, finish, call, httpError } from '../../shared/http.js';
import { q, tx, type Tx } from '../../shared/db.js';
import { config } from '../../shared/config.js';
import { enqueue, startRelay } from '../../shared/outbox.js';
import { requireRole, canSee, issueToken } from '../../shared/auth.js';
import { now } from '../../shared/clock.js';
import { log } from '../../shared/trace.js';
import { nextPaymentStatus, type GatewayReport, type PaymentStatus } from '../../domain/payments.js';
import { Streams } from '../../domain/events.js';
import { DISTRICTS, rng, applicantId } from '../../domain/demo.js';

const S = 'applications';
export const EXAM_FEE = 500;

/** Confirm an applicant (fee paid or waived) and announce it, in the caller's transaction. */
async function confirm(c: Tx, id: string) {
  const { rows } = await c.query(`UPDATE ${S}.applicants SET status='CONFIRMED' WHERE id=$1 AND status<>'CONFIRMED' RETURNING *`, [id]);
  if (!rows.length) return; // already confirmed: never announce twice
  const a = rows[0];
  await enqueue(c, S, Streams.applicantConfirmed, 'applicant.confirmed', {
    applicantId: a.id,
    name: a.name,
    districts: a.districts,
    accessibility: { groundFloor: a.needs_ground_floor, scribe: a.needs_scribe },
    appliedAt: a.applied_at.toISOString(),
    photoVersion: a.photo_version,
  }, 2);
}

/**
 * Apply one gateway report (callback OR status query) to a payment. Row lock + the shared
 * nextPaymentStatus rule make this safe under any number of duplicate / late / concurrent reports.
 */
export async function applyGatewayReport(paymentId: string, report: GatewayReport, source: 'CALLBACK' | 'STATUS_QUERY', payload: unknown) {
  return tx(async (c) => {
    const { rows } = await c.query(`SELECT * FROM ${S}.payments WHERE id=$1 FOR UPDATE`, [paymentId]);
    if (!rows.length) return { applied: false, reason: 'unknown payment' };
    const p = rows[0];
    const next = nextPaymentStatus(p.status as PaymentStatus, report);
    await c.query(`INSERT INTO ${S}.payment_events (payment_id, source, report, applied, payload) VALUES ($1,$2,$3,$4,$5)`, [
      paymentId, source, report, next !== null, JSON.stringify(payload),
    ]);
    if (!next) return { applied: false, status: p.status };
    await c.query(
      `UPDATE ${S}.payments SET status=$2, gateway_txn_id=COALESCE($3, gateway_txn_id), updated_at=now(), captured_at=CASE WHEN $2='CAPTURED' THEN now() ELSE captured_at END WHERE id=$1`,
      [paymentId, next, (payload as any)?.txnId ?? null],
    );
    if (next === 'CAPTURED') await confirm(c, p.applicant_id);
    log('info', 'payment moved', { paymentId, from: p.status, to: next, source });
    return { applied: true, status: next };
  });
}

/** Bulk-create confirmed (fee-waived) demo applicants. Used by seeding and the allocation scenario. */
export async function seedApplicants(count: number, seed: number, startAt = 1) {
  const r = rng(seed);
  const base = new Date('2026-09-01T00:00:00Z').getTime();
  const chunk = 2000;
  for (let off = 0; off < count; off += chunk) {
    await tx(async (c) => {
      const ids: string[] = [], names: string[] = [], dobs: string[] = [], phones: string[] = [], d: string[] = [], gf: boolean[] = [], sc: boolean[] = [], at: string[] = [];
      for (let i = off; i < Math.min(count, off + chunk); i++) {
        const n = startAt + i;
        const prefs = new Set<string>();
        while (prefs.size < 3) prefs.add(DISTRICTS[Math.floor(r() * DISTRICTS.length)]);
        ids.push(applicantId(n));
        names.push(`Demo Candidate ${n}`);
        dobs.push(n === 1 ? '2000-01-01' : `${1990 + Math.floor(r() * 15)}-${String(1 + Math.floor(r() * 12)).padStart(2, '0')}-${String(1 + Math.floor(r() * 28)).padStart(2, '0')}`);
        phones.push(`9${String(Math.floor(r() * 1e9)).padStart(9, '0')}`);
        d.push(`{${[...prefs].join(',')}}`);
        gf.push(r() < 0.02);
        sc.push(r() < 0.01);
        at.push(new Date(base + Math.floor(r() * 30 * 86400_000)).toISOString());
      }
      await c.query(
        `INSERT INTO ${S}.applicants (id, name, dob, phone, districts, needs_ground_floor, needs_scribe, fee_waiver, status, applied_at)
         SELECT id, name, dob, phone, d::text[], gf, sc, true, 'REGISTERED', at
         FROM unnest($1::text[], $2::text[], $3::date[], $4::text[], $5::text[], $6::bool[], $7::bool[], $8::timestamptz[]) AS x(id,name,dob,phone,d,gf,sc,at)
         ON CONFLICT (id) DO NOTHING`,
        [ids, names, dobs, phones, d, gf, sc, at],
      );
      for (const id of ids) await confirm(c, id);
    });
  }
}

export function startApplications() {
  const app = createApp(S);

  // ---- login (one per role, demo only) ----
  app.post('/auth/login', async (req, res) => {
    const { username, password } = req.body ?? {};
    if (username === 'admin' && password === config.adminPassword) return res.json({ token: issueToken({ sub: 'admin', role: 'admin' }), role: 'admin' });
    if (username?.startsWith?.('hub') && password === config.hubPassword) return res.json({ token: issueToken({ sub: username, role: 'hub' }), role: 'hub' });
    if (username?.startsWith?.('dept') && password === config.adminPassword) return res.json({ token: issueToken({ sub: username, role: 'department' }), role: 'department' });
    // candidates: applicant id + date of birth
    const { rows } = await q(`SELECT id FROM ${S}.applicants WHERE id=$1 AND dob=$2`, [username, password]);
    if (rows.length) return res.json({ token: issueToken({ sub: rows[0].id, role: 'candidate' }), role: 'candidate', applicantId: rows[0].id });
    res.status(401).json({ error: 'bad credentials' });
  });

  // ---- apply ----
  app.post('/applications', async (req, res) => {
    const b = req.body ?? {};
    const districts: string[] = b.districts ?? [];
    if (!b.name || !b.dob || !b.phone || districts.length !== 3 || new Set(districts).size !== 3 || !districts.every((d) => DISTRICTS.includes(d)))
      throw httpError(400, 'name, dob, phone and 3 different valid districts are required');
    const id = await tx(async (c) => {
      const { rows } = await c.query(`SELECT 'A' || lpad(nextval('${S}.applicant_seq')::text, 7, '0') AS id`);
      const newId = rows[0].id;
      await c.query(
        `INSERT INTO ${S}.applicants (id, name, dob, phone, districts, needs_ground_floor, needs_scribe, fee_waiver, status, applied_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'REGISTERED',$9)`,
        [newId, b.name, b.dob, b.phone, districts, !!b.needsGroundFloor, !!b.needsScribe, !!b.feeWaiver, (await now()).toISOString()],
      );
      // Fee waiver eligibility is assumed verified by the board before this point (see solution.md).
      if (b.feeWaiver) await confirm(c, newId);
      return newId;
    });
    res.status(201).json({ applicantId: id, login: { username: id, password: b.dob } });
  });

  app.get('/applications/:id', requireRole('candidate', 'admin'), async (req, res) => {
    if (!canSee(req, String(req.params.id))) return res.status(403).json({ error: 'forbidden' });
    const { rows } = await q(`SELECT a.*, p.id AS payment_id, p.status AS payment_status FROM ${S}.applicants a LEFT JOIN ${S}.payments p ON p.applicant_id=a.id WHERE a.id=$1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    res.json(rows[0]);
  });

  // ---- photo update (scenario 5): bump the version and announce it; allocation reissues the card ----
  app.post('/applications/:id/photo', requireRole('candidate', 'admin'), async (req, res) => {
    const id = String(req.params.id);
    if (!canSee(req, id)) return res.status(403).json({ error: 'forbidden' });
    const v = await tx(async (c) => {
      const { rows } = await c.query(`UPDATE ${S}.applicants SET photo_version=photo_version+1 WHERE id=$1 RETURNING photo_version`, [id]);
      if (!rows.length) throw httpError(404, 'no such applicant');
      await enqueue(c, S, Streams.photoUpdated, 'applicant.photo_updated', { applicantId: id, photoVersion: rows[0].photo_version });
      return rows[0].photo_version;
    });
    res.json({ applicantId: id, photoVersion: v });
  });

  // ---- pay: idempotent; repeated clicks reuse the one payment row and the one gateway order ----
  app.post('/applications/:id/pay', requireRole('candidate', 'admin'), async (req, res) => {
    const id = String(req.params.id);
    if (!canSee(req, id)) return res.status(403).json({ error: 'forbidden' });
    const p = await tx(async (c) => {
      const a = (await c.query(`SELECT * FROM ${S}.applicants WHERE id=$1`, [id])).rows[0];
      if (!a) throw httpError(404, 'no such applicant');
      if (a.fee_waiver) throw httpError(409, 'fee waived, nothing to pay');
      await c.query(`INSERT INTO ${S}.payments (id, applicant_id, amount, status) VALUES ($1,$2,$3,'INITIATED') ON CONFLICT (applicant_id) DO NOTHING`, [randomUUID(), id, EXAM_FEE]);
      const row = (await c.query(`SELECT * FROM ${S}.payments WHERE applicant_id=$1 FOR UPDATE`, [id])).rows[0];
      if (row.status === 'FAILED') await c.query(`UPDATE ${S}.payments SET status='INITIATED', updated_at=now() WHERE id=$1`, [row.id]); // retry on the same order
      return row;
    });
    if (p.status === 'CAPTURED') return res.json({ paymentId: p.id, status: 'CAPTURED', message: 'already paid' });
    try {
      const r = await call(`${config.urls.simulators}/gateway/orders`, {
        method: 'POST',
        timeoutMs: 2000,
        body: JSON.stringify({ orderId: p.id, amount: p.amount, reference: id, callbackUrl: `${config.urls.applications}/payments/callback` }),
      });
      const body = await r.json();
      res.json({ paymentId: p.id, status: 'INITIATED', payUrl: body.payUrl });
    } catch {
      // Gateway timed out. The order may or may not exist there; the callback or the reconciler will tell us.
      res.status(202).json({ paymentId: p.id, status: 'INITIATED', message: 'gateway is slow; your payment will be confirmed automatically, do not pay again' });
    }
  });

  // ---- gateway callback: signed, idempotent, always 200 once recorded ----
  app.post('/payments/callback', async (req, res) => {
    const sig = Buffer.from(String(req.header('x-gateway-signature') ?? ''));
    const expected = Buffer.from(createHmac('sha256', config.gatewaySecret).update(JSON.stringify(req.body)).digest('hex'));
    if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return res.status(401).json({ error: 'bad signature' });
    const { orderId, status, txnId } = req.body;
    const result = await applyGatewayReport(orderId, status as GatewayReport, 'CALLBACK', { txnId, status });
    res.json(result);
  });

  // ---- admin ----
  app.post('/admin/seed', requireRole('admin'), async (req, res) => {
    await seedApplicants(Number(req.body.count ?? 1000), Number(req.body.seed ?? 42), Number(req.body.startAt ?? 1));
    res.json({ ok: true });
  });

  app.get('/admin/payments/:applicantId', requireRole('admin'), async (req, res) => {
    const p = (await q(`SELECT * FROM ${S}.payments WHERE applicant_id=$1`, [req.params.applicantId])).rows[0];
    const events = p ? (await q(`SELECT source, report, applied, received_at FROM ${S}.payment_events WHERE payment_id=$1 ORDER BY id`, [p.id])).rows : [];
    const announced = (await q(`SELECT count(*)::int n FROM ${S}.outbox WHERE type='applicant.confirmed' AND payload->'data'->>'applicantId'=$1`, [req.params.applicantId])).rows[0].n;
    res.json({ payment: p ?? null, events, confirmedEventsEmitted: announced });
  });

  app.get('/admin/invariants', requireRole('admin'), async (_req, res) => {
    const multiPay = (await q(`SELECT count(*)::int n FROM (SELECT applicant_id FROM ${S}.payments WHERE status='CAPTURED' GROUP BY applicant_id HAVING count(*)>1) x`)).rows[0].n;
    const dupConfirm = (await q(`SELECT count(*)::int n FROM (SELECT payload->'data'->>'applicantId' a FROM ${S}.outbox WHERE type='applicant.confirmed' GROUP BY 1 HAVING count(*)>1) x`)).rows[0].n;
    const unpublished = (await q(`SELECT count(*)::int n FROM ${S}.outbox WHERE published_at IS NULL`)).rows[0].n;
    res.json({
      service: S,
      checks: [
        { invariant: 1, name: 'no applicant has more than one captured exam fee', ok: multiPay === 0, detail: { violations: multiPay } },
        { invariant: 1, name: 'each applicant is announced as confirmed at most once', ok: dupConfirm === 0, detail: { violations: dupConfirm } },
      ],
      info: { unpublishedOutbox: unpublished },
    });
  });

  startRelay(S);
  startReconciler();
  finish(app, S, config.port);
}

/**
 * Reconciler: the gateway's callback can be lost or late, so every INITIATED payment older than 30s
 * is checked with the gateway's status query. Both paths go through applyGatewayReport.
 */
function startReconciler() {
  setInterval(async () => {
    try {
      const cutoff = new Date((await now()).getTime() - 30_000);
      const { rows } = await q(`SELECT id FROM ${S}.payments WHERE status='INITIATED' AND updated_at < $1 LIMIT 200`, [cutoff]);
      for (const p of rows) {
        const r = await call(`${config.urls.simulators}/gateway/orders/${p.id}`, { timeoutMs: 3000 }).catch(() => null);
        if (!r) continue;
        const body = await r.json();
        await applyGatewayReport(p.id, body.status as GatewayReport, 'STATUS_QUERY', body);
        await q(`UPDATE ${S}.payments SET updated_at=now() WHERE id=$1 AND status='INITIATED'`, [p.id]); // back off
      }
    } catch (e: any) {
      log('warn', 'reconciler error', { error: e.message });
    }
  }, 5000);
}

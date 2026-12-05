import { randomUUID } from 'node:crypto';
import { createApp, finish, httpError } from '../../shared/http.js';
import { q, tx } from '../../shared/db.js';
import { config } from '../../shared/config.js';
import { enqueue, startRelay, firstTime } from '../../shared/outbox.js';
import { startConsumer } from '../../shared/bus.js';
import { requireRole, canSee } from '../../shared/auth.js';
import { getObject, Buckets } from '../../shared/storage.js';
import { Streams, type ApplicantConfirmedV2 } from '../../domain/events.js';

const S = 'allocation';
const CHUNK = 200; // admit cards per bulk job message

/** Create PENDING cards for everyone in a run who has no live card, and queue them in chunks. */
export async function startCardGeneration(runId?: number) {
  return tx(async (c) => {
    const run = runId ?? (await c.query(`SELECT id FROM ${S}.allocation_runs WHERE status='DONE' ORDER BY id DESC LIMIT 1`)).rows[0]?.id;
    if (!run) throw httpError(409, 'no finished allocation run');
    // A card whose seat no longer matches this run is replaced (invariant 8: the old one turns INVALID).
    await c.query(
      `UPDATE ${S}.admit_cards c SET status='INVALID', invalid_reason='seat changed by allocation run ' || $1
       FROM ${S}.seat_assignments s WHERE s.run_id=$1 AND c.applicant_id=s.applicant_id AND c.status<>'INVALID'
         AND (c.centre_id, c.shift, c.seat_no) IS DISTINCT FROM (s.centre_id, s.shift, s.seat_no)`, [run]);
    const ins = await c.query(
      `INSERT INTO ${S}.admit_cards (id, applicant_id, version, run_id, centre_id, shift, seat_no, photo_version, status, object_key)
       SELECT gen_random_uuid(), s.applicant_id, v.next, s.run_id, s.centre_id, s.shift, s.seat_no, cd.photo_version, 'PENDING',
              s.applicant_id || '/v' || v.next || '.pdf'
       FROM ${S}.seat_assignments s
       JOIN ${S}.candidates cd ON cd.applicant_id = s.applicant_id
       CROSS JOIN LATERAL (SELECT COALESCE(max(version),0)+1 AS next FROM ${S}.admit_cards x WHERE x.applicant_id=s.applicant_id) v
       WHERE s.run_id=$1 AND NOT EXISTS (SELECT 1 FROM ${S}.admit_cards l WHERE l.applicant_id=s.applicant_id AND l.status<>'INVALID')`, [run]);
    // Queue every PENDING card, not only the new ones: re-running "generate" also fills any gap.
    const { rows } = await c.query(`SELECT id FROM ${S}.admit_cards WHERE status='PENDING' ORDER BY applicant_id`);
    for (let i = 0; i < rows.length; i += CHUNK)
      await enqueue(c, S, Streams.admitCardsBulk, 'admitcards.generate', { cardIds: rows.slice(i, i + CHUNK).map((r) => r.id) });
    return { runId: run, created: ins.rowCount, queued: rows.length, jobs: Math.ceil(rows.length / CHUNK) };
  });
}

export function startAllocation() {
  const app = createApp(S);

  // Applicants arrive only as events; this service never reads the applications database.
  startConsumer({
    group: 'allocation-svc',
    streams: [Streams.applicantConfirmed, Streams.photoUpdated],
    handler: async (env) => {
      await tx(async (c) => {
        if (!(await firstTime(c, S, 'allocation-svc', env.id))) return;
        if (env.type === 'applicant.confirmed') {
          const d = env.data as ApplicantConfirmedV2;
          await c.query(
            `INSERT INTO ${S}.candidates (applicant_id, name, districts, needs_ground_floor, needs_scribe, applied_at, photo_version)
             VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (applicant_id) DO NOTHING`,
            [d.applicantId, d.name, d.districts, d.accessibility.groundFloor, d.accessibility.scribe, d.appliedAt, d.photoVersion]);
        } else if (env.type === 'applicant.photo_updated') {
          const { applicantId, photoVersion } = env.data;
          // Events can arrive out of order: only ever move the photo version forward.
          const up = await c.query(`UPDATE ${S}.candidates SET photo_version=$2 WHERE applicant_id=$1 AND photo_version<$2`, [applicantId, photoVersion]);
          if (!up.rowCount) return;
          const live = (await c.query(`SELECT * FROM ${S}.admit_cards WHERE applicant_id=$1 AND status<>'INVALID' FOR UPDATE`, [applicantId])).rows[0];
          if (!live || live.photo_version >= photoVersion) return;
          // Scenario 5: replace just this card and put it on the urgent queue, ahead of any bulk run.
          const newId = randomUUID();
          const version = live.version + 1;
          await c.query(`UPDATE ${S}.admit_cards SET status='INVALID', invalid_reason='photo updated', replaced_by=$2 WHERE id=$1`, [live.id, newId]);
          await c.query(
            `INSERT INTO ${S}.admit_cards (id, applicant_id, version, run_id, centre_id, shift, seat_no, photo_version, status, object_key)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',$9)`,
            [newId, applicantId, version, live.run_id, live.centre_id, live.shift, live.seat_no, photoVersion, `${applicantId}/v${version}.pdf`]);
          await enqueue(c, S, Streams.admitCardsUrgent, 'admitcards.generate', { cardIds: [newId] });
        }
      });
    },
  });

  app.post('/admin/allocation/runs', requireRole('admin'), async (req, res) => {
    const requestId = String(req.body?.requestId ?? randomUUID());
    await tx((c) => enqueue(c, S, Streams.allocationJobs, 'allocation.run', { requestId }));
    res.status(202).json({ requestId });
  });

  app.get('/admin/allocation/runs', requireRole('admin'), async (_req, res) => {
    const { rows } = await q(`SELECT id, request_id, status, input_hash, result_hash, candidate_count, allocated_count, cardinality(unallocated) AS unallocated_count, created_at, finished_at FROM ${S}.allocation_runs ORDER BY id`);
    res.json(rows);
  });

  app.post('/admin/admit-cards/generate', requireRole('admin'), async (req, res) => {
    res.status(202).json(await startCardGeneration(req.body?.runId));
  });

  app.get('/admin/stats', requireRole('admin'), async (_req, res) => {
    const cands = (await q(`SELECT count(*)::int n FROM ${S}.candidates`)).rows[0].n;
    const cards = (await q(`SELECT status, count(*)::int n FROM ${S}.admit_cards GROUP BY status`)).rows;
    res.json({ candidates: cands, cards: Object.fromEntries(cards.map((r) => [r.status, r.n])) });
  });

  // Roster for a shift: used by scanning hubs to know whose sheets they hold.
  app.get('/roster', requireRole('admin', 'hub'), async (req, res) => {
    const { rows } = await q(
      `SELECT applicant_id, centre_id FROM ${S}.seat_assignments WHERE shift=$1 AND run_id=(SELECT max(id) FROM ${S}.allocation_runs WHERE status='DONE') ORDER BY applicant_id`,
      [Number(req.query.shift ?? 1)]);
    res.json(rows);
  });

  // Candidate: where is my admit card?
  app.get('/admit-cards/:applicantId', requireRole('candidate', 'admin'), async (req, res) => {
    const id = String(req.params.applicantId);
    if (!canSee(req, id)) return res.status(403).json({ error: 'forbidden' });
    const card = (await q(`SELECT a.id, a.version, a.status, a.centre_id, a.shift, a.seat_no, a.generated_at, a.created_at, ce.name AS centre_name, ce.district
      FROM ${S}.admit_cards a JOIN ${S}.centres ce ON ce.id=a.centre_id WHERE a.applicant_id=$1 AND a.status<>'INVALID'`, [id])).rows[0];
    if (!card) return res.json({ status: 'NOT_ALLOCATED_YET' });
    if (card.status === 'PENDING') {
      const ahead = (await q(`SELECT count(*)::int n FROM ${S}.admit_cards WHERE status='PENDING' AND applicant_id < $1`, [id])).rows[0].n;
      return res.json({ ...card, message: `being generated; about ${ahead} cards ahead of yours` });
    }
    res.json({ ...card, downloadUrl: `/admit-cards/${id}/pdf`, verifyUrl: `/verify/admit-card/${card.id}` });
  });

  app.get('/admit-cards/:applicantId/pdf', requireRole('candidate', 'admin'), async (req, res) => {
    const id = String(req.params.applicantId);
    if (!canSee(req, id)) return res.status(403).json({ error: 'forbidden' });
    const card = (await q(`SELECT object_key FROM ${S}.admit_cards WHERE applicant_id=$1 AND status='READY'`, [id])).rows[0];
    if (!card) return res.status(404).json({ error: 'admit card not ready' });
    res.type('application/pdf').send(await getObject(Buckets.admitCards, card.object_key));
  });

  // Public QR check. Shows validity and venue only, never name, photo or other personal details.
  app.get('/verify/admit-card/:cardId', async (req, res) => {
    const c = (await q(`SELECT id, applicant_id, version, status, centre_id, shift, invalid_reason, replaced_by FROM ${S}.admit_cards WHERE id=$1`, [req.params.cardId]).catch(() => ({ rows: [] }))).rows[0];
    if (!c) return res.status(404).json({ valid: false, reason: 'unknown card' });
    res.json({
      valid: c.status === 'READY',
      status: c.status,
      rollNumber: c.applicant_id,
      version: c.version,
      centre: c.centre_id,
      shift: c.shift,
      ...(c.status === 'INVALID' ? { reason: c.invalid_reason, replacedBy: c.replaced_by } : {}),
    });
  });

  app.get('/admin/invariants', requireRole('admin'), async (_req, res) => {
    const lastRun = (await q(`SELECT * FROM ${S}.allocation_runs WHERE status='DONE' ORDER BY id DESC LIMIT 1`)).rows[0];
    const overfill = (await q(`SELECT count(*)::int n FROM (SELECT s.run_id, s.centre_id, s.shift FROM ${S}.seat_assignments s JOIN ${S}.centres c ON c.id=s.centre_id GROUP BY 1,2,3, c.capacity HAVING count(*) > c.capacity) x`)).rows[0].n;
    const gfMissed = (await q(`SELECT count(*)::int n FROM ${S}.seat_assignments s JOIN ${S}.candidates c USING (applicant_id) WHERE c.needs_ground_floor AND NOT s.ground_floor`)).rows[0].n;
    const hashes = (await q(`SELECT input_hash, count(DISTINCT result_hash)::int n FROM ${S}.allocation_runs WHERE status='DONE' GROUP BY input_hash`)).rows;
    const nonDeterministic = hashes.filter((h) => h.n > 1).length;
    const twoLive = (await q(`SELECT count(*)::int n FROM (SELECT applicant_id FROM ${S}.admit_cards WHERE status<>'INVALID' GROUP BY 1 HAVING count(*)>1) x`)).rows[0].n;
    const seatsInLast = lastRun ? (await q(`SELECT count(*)::int n FROM ${S}.seat_assignments WHERE run_id=$1`, [lastRun.id])).rows[0].n : 0;
    const cardsForLast = lastRun ? (await q(`SELECT count(*)::int n FROM ${S}.admit_cards WHERE run_id=$1 AND status<>'INVALID'`, [lastRun.id])).rows[0].n : 0;
    const pending = (await q(`SELECT count(*)::int n FROM ${S}.admit_cards WHERE status='PENDING'`)).rows[0].n;
    res.json({
      service: S,
      checks: [
        { invariant: 2, name: 'no centre/shift has more candidates than seats', ok: overfill === 0, detail: { violations: overfill } },
        { invariant: 3, name: 'same input always gave the same allocation', ok: nonDeterministic === 0, detail: { inputsWithDifferentResults: nonDeterministic } },
        { invariant: 3, name: 'every ground-floor need was met', ok: gfMissed === 0, detail: { violations: gfMissed } },
        { invariant: 8, name: 'at most one live admit card per candidate', ok: twoLive === 0, detail: { violations: twoLive } },
      ],
      info: { lastRun: lastRun?.id, seatsInLastRun: seatsInLast, liveCardsForLastRun: cardsForLast, pendingCards: pending, unallocated: lastRun?.unallocated?.length ?? 0 },
    });
  });

  startRelay(S);
  finish(app, S, config.port);
}

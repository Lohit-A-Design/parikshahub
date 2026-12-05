import { createHash } from 'node:crypto';
import express from 'express';
import { createApp, finish, httpError } from '../../shared/http.js';
import { q, tx, type Tx } from '../../shared/db.js';
import { config } from '../../shared/config.js';
import { redis } from '../../shared/redis.js';
import { enqueue, startRelay } from '../../shared/outbox.js';
import { requireRole, canSee } from '../../shared/auth.js';
import { putObject, Buckets } from '../../shared/storage.js';
import { log } from '../../shared/trace.js';
import { Streams } from '../../domain/events.js';
import { explainChange, type KeyItem } from '../../domain/scoring.js';
import { normalise } from '../../domain/normalise.js';

const S = 'scoring';
const CHUNK = 200;

/** Serialise key publication and batch completion per shift, so no sheet misses the latest key. */
const lockShift = (c: Tx, shift: number) => c.query('SELECT pg_advisory_xact_lock(4242, $1)', [shift]);

async function queueScoring(c: Tx, keyId: number, sheetIds: string[]) {
  for (let i = 0; i < sheetIds.length; i += CHUNK)
    await enqueue(c, S, Streams.scoringJobs, 'scoring.score', { keyId, sheetIds: sheetIds.slice(i, i + CHUNK) });
}

export async function loadKey(keyId: number): Promise<KeyItem[]> {
  const { rows } = await q(`SELECT q, correct, dropped FROM ${S}.key_items WHERE key_id=$1 ORDER BY q`, [keyId]);
  return rows;
}

/**
 * Publish a new answer key version for a shift. Either full items, or `changes` applied to the latest
 * version. Then every scorable sheet of that shift is queued for (re-)scoring against the new version.
 */
export async function publishKey(shift: number, stage: string, note: string, items?: KeyItem[], changes?: { q: number; correct?: string[]; dropped?: boolean }[]) {
  return tx(async (c) => {
    await lockShift(c, shift);
    const prev = (await c.query(`SELECT id, version FROM ${S}.answer_keys WHERE shift=$1 ORDER BY version DESC LIMIT 1`, [shift])).rows[0];
    let next: KeyItem[];
    if (items) next = items;
    else {
      if (!prev) throw httpError(409, 'no earlier key to change');
      next = (await c.query(`SELECT q, correct, dropped FROM ${S}.key_items WHERE key_id=$1 ORDER BY q`, [prev.id])).rows;
      for (const ch of changes ?? []) {
        const it = next.find((x) => x.q === ch.q);
        if (!it) throw httpError(400, `no question ${ch.q}`);
        if (ch.correct) it.correct = ch.correct;
        if (ch.dropped !== undefined) it.dropped = ch.dropped;
      }
    }
    const version = (prev?.version ?? 0) + 1;
    const keyId = (await c.query(`INSERT INTO ${S}.answer_keys (shift, version, stage, note) VALUES ($1,$2,$3,$4) RETURNING id`, [shift, version, stage, note])).rows[0].id;
    await c.query(`INSERT INTO ${S}.key_items (key_id, q, correct, dropped) SELECT $1, q, c::text[], d FROM unnest($2::int[], $3::text[], $4::bool[]) AS x(q, c, d)`,
      [keyId, next.map((i) => i.q), next.map((i) => `{${i.correct.join(',')}}`), next.map((i) => i.dropped)]);
    const sheets = (await c.query(`SELECT s.id FROM ${S}.sheets s WHERE s.shift=$1 AND s.status IN ('RECEIVED','SCORED')
      AND EXISTS (SELECT 1 FROM ${S}.batch_sheets bs JOIN ${S}.batches b ON b.id=bs.batch_id WHERE bs.sheet_id=s.id AND b.status='COMPLETE') ORDER BY s.id`, [shift])).rows.map((r) => r.id);
    await queueScoring(c, keyId, sheets);
    await enqueue(c, S, Streams.answerKeyPublished, 'answerkey.published', { keyId, shift, version, stage, note });
    return { keyId, shift, version, queuedSheets: sheets.length };
  });
}

/**
 * Compute a normalisation once the latest key of every shift has scored every scorable sheet.
 * The key signature is unique, so concurrent workers compute each normalisation exactly once.
 * Sheets in human REVIEW do not block this (provisional numbers); they DO block publication.
 */
export async function tryNormalise() {
  const keys = (await q(`SELECT DISTINCT ON (shift) id, shift FROM ${S}.answer_keys ORDER BY shift, version DESC`)).rows;
  if (keys.length < 3) return null;
  const receiving = (await q(`SELECT count(*)::int n FROM ${S}.batches WHERE status<>'COMPLETE'`)).rows[0].n;
  if (receiving) return null;
  for (const k of keys) {
    const { rows } = await q(
      `SELECT (SELECT count(*) FROM ${S}.sheets WHERE shift=$1 AND status IN ('RECEIVED','SCORED'))::int AS need,
              (SELECT count(*) FROM ${S}.scores WHERE key_id=$2)::int AS have`, [k.shift, k.id]);
    if (rows[0].need === 0 || rows[0].have < rows[0].need) return null;
  }
  const signature = keys.map((k) => `${k.shift}:${k.id}`).join('|');
  return tx(async (c) => {
    const ins = await c.query(`INSERT INTO ${S}.normalisations (key_signature, key_ids, status) VALUES ($1,$2,'COMPUTING') ON CONFLICT (key_signature) DO NOTHING RETURNING id`,
      [signature, JSON.stringify(Object.fromEntries(keys.map((k) => [k.shift, k.id])))]);
    if (!ins.rowCount) return null;
    const nid = ins.rows[0].id;
    const rows = (await c.query(`SELECT sheet_id, applicant_id, shift, key_id, raw, wrong FROM ${S}.scores WHERE key_id = ANY($1)`, [keys.map((k) => k.id)])).rows;
    const { marks, stats } = normalise(rows.map((r) => ({ applicantId: r.applicant_id, shift: r.shift, raw: Number(r.raw) })));
    for (let i = 0; i < rows.length; i += 5000) {
      const part = rows.slice(i, i + 5000);
      const m = marks.slice(i, i + 5000);
      await c.query(
        `INSERT INTO ${S}.marks (normalisation_id, applicant_id, sheet_id, key_id, shift, raw, wrong, normalised)
         SELECT $1, * FROM unnest($2::text[], $3::text[], $4::int[], $5::int[], $6::numeric[], $7::int[], $8::numeric[])`,
        [nid, part.map((r) => r.applicant_id), part.map((r) => r.sheet_id), part.map((r) => r.key_id), part.map((r) => r.shift),
          part.map((r) => r.raw), part.map((r) => r.wrong), m.map((x) => x.normalised)]);
    }
    await c.query(`UPDATE ${S}.normalisations SET status='DONE', stats=$2 WHERE id=$1`, [nid, JSON.stringify(stats)]);
    await enqueue(c, S, Streams.marksNormalised, 'marks.normalised', { normalisationId: nid, keyIds: Object.fromEntries(keys.map((k) => [k.shift, k.id])), candidates: rows.length });
    log('info', 'normalisation computed', { normalisationId: nid, signature, candidates: rows.length });
    return nid;
  });
}

export function startScoring() {
  const app = createApp(S);

  // ---------- answer keys (versioned data) ----------
  app.post('/admin/keys', requireRole('admin'), async (req, res) => {
    const { shift, stage = 'FINAL', note = '', items, changes } = req.body ?? {};
    if (![1, 2, 3].includes(Number(shift))) throw httpError(400, 'shift must be 1, 2 or 3');
    res.status(201).json(await publishKey(Number(shift), stage, note, items, changes));
  });
  app.get('/keys', async (_req, res) => {
    res.json((await q(`SELECT id, shift, version, stage, note, published_at FROM ${S}.answer_keys ORDER BY shift, version`)).rows);
  });

  // ---------- scan ingestion: resumable, idempotent ----------
  app.post('/batches', requireRole('hub', 'admin'), async (req, res) => {
    const { batchId, shift, expected } = req.body ?? {};
    if (!batchId || ![1, 2, 3].includes(Number(shift)) || !(expected > 0)) throw httpError(400, 'batchId, shift, expected required');
    await q(`INSERT INTO ${S}.batches (id, hub_id, shift, expected, status) VALUES ($1,$2,$3,$4,'RECEIVING') ON CONFLICT (id) DO NOTHING`,
      [batchId, (req as any).user.sub, shift, expected]);
    res.json((await q(`SELECT * FROM ${S}.batches WHERE id=$1`, [batchId])).rows[0]);
  });

  // What has the server already got? A hub calls this after a broken upload and sends only the rest.
  app.get('/batches/:id', requireRole('hub', 'admin'), async (req, res) => {
    const b = (await q(`SELECT * FROM ${S}.batches WHERE id=$1`, [req.params.id])).rows[0];
    if (!b) return res.status(404).json({ error: 'no such batch' });
    const ids = (await q(`SELECT sheet_id FROM ${S}.batch_sheets WHERE batch_id=$1 ORDER BY sheet_id`, [req.params.id])).rows.map((r) => r.sheet_id);
    res.json({ ...b, received: ids.length, receivedIds: ids });
  });

  app.put('/batches/:batchId/sheets/:sheetId', requireRole('hub', 'admin'), express.raw({ type: '*/*', limit: '5mb' }), async (req, res) => {
    const { batchId, sheetId } = req.params as Record<string, string>;
    const body = req.body as Buffer;
    const applicantId = req.header('x-applicant-id');
    if (!Buffer.isBuffer(body) || !body.length || !applicantId) throw httpError(400, 'image body and x-applicant-id header required');
    const sha = createHash('sha256').update(body).digest('hex');
    if (req.header('x-sha256') && req.header('x-sha256') !== sha) throw httpError(400, 'checksum mismatch: upload was damaged in transit, resend');
    const batch = (await q(`SELECT * FROM ${S}.batches WHERE id=$1`, [batchId])).rows[0];
    if (!batch) throw httpError(404, 'create the batch first');
    const existing = (await q(`SELECT sha256, applicant_id FROM ${S}.sheets WHERE id=$1`, [sheetId])).rows[0];
    if (existing) {
      if (existing.sha256 !== sha) return res.status(409).json({ error: 'a different image was already received for this sheet id', sheetId });
      await q(`UPDATE ${S}.sheets SET upload_count=upload_count+1 WHERE id=$1`, [sheetId]);
      await q(`INSERT INTO ${S}.batch_sheets (batch_id, sheet_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [batchId, sheetId]);
      return res.json({ sheetId, duplicate: true });
    }
    // File first, row second: a crash in between leaves only an orphan file, never a row without its image.
    const key = `${sheetId}/${sha.slice(0, 16)}.img`;
    await putObject(Buckets.sheets, key, body, 'application/octet-stream');
    const ins = await tx(async (c) => {
      const r = await c.query(`INSERT INTO ${S}.sheets (id, batch_id, applicant_id, shift, object_key, sha256, status) VALUES ($1,$2,$3,$4,$5,$6,'RECEIVED') ON CONFLICT DO NOTHING`,
        [sheetId, batchId, applicantId, batch.shift, key, sha]);
      await c.query(`INSERT INTO ${S}.batch_sheets (batch_id, sheet_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [batchId, sheetId]);
      return r;
    });
    res.status(ins.rowCount ? 201 : 200).json({ sheetId, duplicate: !ins.rowCount });
  });

  app.post('/batches/:id/complete', requireRole('hub', 'admin'), async (req, res) => {
    const out = await tx(async (c) => {
      const b = (await c.query(`SELECT * FROM ${S}.batches WHERE id=$1 FOR UPDATE`, [req.params.id])).rows[0];
      if (!b) throw httpError(404, 'no such batch');
      await lockShift(c, b.shift);
      const ids = (await c.query(`SELECT sheet_id FROM ${S}.batch_sheets WHERE batch_id=$1 ORDER BY sheet_id`, [b.id])).rows.map((r) => r.sheet_id);
      if (ids.length < b.expected) throw httpError(409, `batch incomplete: ${ids.length}/${b.expected} sheets received`);
      if (b.status === 'COMPLETE') return { batchId: b.id, alreadyComplete: true, sheets: ids.length };
      await c.query(`UPDATE ${S}.batches SET status='COMPLETE', completed_at=now() WHERE id=$1`, [b.id]);
      const key = (await c.query(`SELECT id FROM ${S}.answer_keys WHERE shift=$1 ORDER BY version DESC LIMIT 1`, [b.shift])).rows[0];
      if (key) await queueScoring(c, key.id, ids);
      return { batchId: b.id, sheets: ids.length, queuedForKey: key?.id ?? null };
    });
    res.json(out);
  });

  // ---------- results / explanations ----------
  app.get('/candidates/:applicantId/marks', requireRole('candidate', 'admin'), async (req, res) => {
    const id = String(req.params.applicantId);
    if (!canSee(req, id)) return res.status(403).json({ error: 'forbidden' });
    const versions = (await q(
      `SELECT m.normalisation_id, m.sheet_id, m.key_id, k.version AS key_version, k.stage, m.shift, m.raw, m.wrong, m.normalised, n.created_at
       FROM ${S}.marks m JOIN ${S}.answer_keys k ON k.id=m.key_id JOIN ${S}.normalisations n ON n.id=m.normalisation_id
       WHERE m.applicant_id=$1 ORDER BY m.normalisation_id`, [id])).rows;
    const history = [];
    for (let i = 0; i < versions.length; i++) {
      const v = versions[i];
      const prev = versions[i - 1];
      let changes: unknown[] = [];
      if (prev && prev.key_id !== v.key_id) {
        const [a, b] = await Promise.all([prev.key_id, v.key_id].map((k) => q(`SELECT details FROM ${S}.scores WHERE sheet_id=$1 AND key_id=$2`, [v.sheet_id, k])));
        changes = explainChange(a.rows[0].details, b.rows[0].details, await loadKey(prev.key_id), await loadKey(v.key_id));
      }
      history.push({
        normalisationVersion: v.normalisation_id,
        answerKey: { id: v.key_id, version: v.key_version, stage: v.stage },
        raw: v.raw, normalised: v.normalised, wrongAnswers: v.wrong,
        changesFromPrevious: prev ? { raw: Number(v.raw) - Number(prev.raw), normalised: Number(v.normalised) - Number(prev.normalised), questions: changes,
          note: prev.key_id === v.key_id ? 'your raw marks did not change; normalised marks moved because another shift\'s key changed the statistics' : undefined } : null,
        traceability: { sheetId: v.sheet_id, keyId: v.key_id, normalisationId: v.normalisation_id },
      });
    }
    res.json({ applicantId: id, history });
  });

  app.get('/admin/review', requireRole('admin'), async (_req, res) => {
    res.json((await q(`SELECT id, batch_id, applicant_id, shift, status, received_at FROM ${S}.sheets WHERE status IN ('REVIEW','CORRUPT') ORDER BY received_at`)).rows);
  });

  app.get('/admin/alerts', requireRole('admin'), async (_req, res) => {
    const items = await redis.xrevrange('alerts', '+', '-', 'COUNT', 50);
    const toObj = (f: string[]) => Object.fromEntries(f.filter((_, i) => i % 2 === 0).map((k, i) => [k, f[i * 2 + 1]]));
    res.json(items.map(([id, f]) => ({ id, ...toObj(f) })));
  });

  app.get('/admin/normalisations', requireRole('admin'), async (_req, res) => {
    res.json((await q(`SELECT id, key_signature, key_ids, status, stats, created_at FROM ${S}.normalisations ORDER BY id`)).rows);
  });

  app.get('/admin/invariants', requireRole('admin'), async (_req, res) => {
    const batchGaps = (await q(`SELECT count(*)::int n FROM ${S}.batches b WHERE b.status='COMPLETE' AND (SELECT count(*) FROM ${S}.batch_sheets s WHERE s.batch_id=b.id) < b.expected`)).rows[0].n;
    const untraceable = (await q(`SELECT count(*)::int n FROM ${S}.marks m LEFT JOIN ${S}.scores s ON s.sheet_id=m.sheet_id AND s.key_id=m.key_id LEFT JOIN ${S}.sheets sh ON sh.id=m.sheet_id WHERE s.sheet_id IS NULL OR sh.object_key IS NULL OR sh.sha256 <> s.sheet_sha256`)).rows[0].n;
    const latest = (await q(`SELECT id, key_ids FROM ${S}.normalisations WHERE status='DONE' ORDER BY id DESC LIMIT 1`)).rows[0];
    let staleSheets = 0;
    if (latest) {
      const keyIds = Object.values(latest.key_ids).map(Number);
      staleSheets = (await q(`SELECT count(*)::int n FROM ${S}.sheets s WHERE s.status='SCORED' AND NOT EXISTS (SELECT 1 FROM ${S}.scores x WHERE x.sheet_id=s.id AND x.key_id = ANY($1))`, [keyIds])).rows[0].n;
    }
    const uploads = (await q(`SELECT count(*)::int sheets, COALESCE(sum(upload_count),0)::int uploads FROM ${S}.sheets`)).rows[0];
    const review = (await q(`SELECT status, count(*)::int n FROM ${S}.sheets WHERE status IN ('REVIEW','CORRUPT') GROUP BY status`)).rows;
    res.json({
      service: S,
      checks: [
        { invariant: 4, name: 'no sheet of a completed batch is missing', ok: batchGaps === 0, detail: { batchesWithGaps: batchGaps } },
        { invariant: 4, name: 'each sheet scored at most once per key version (primary key)', ok: true, detail: 'enforced by PRIMARY KEY (sheet_id, key_id)' },
        { invariant: 5, name: 'every mark traces to its sheet image hash, key version and normalisation', ok: untraceable === 0, detail: { untraceable } },
        { invariant: 6, name: 'latest normalisation covers every scored sheet with the latest keys', ok: staleSheets === 0, detail: { staleSheets } },
      ],
      info: { ...uploads, latestNormalisation: latest?.id ?? null, review: Object.fromEntries(review.map((r) => [r.status, r.n])) },
    });
  });

  startRelay(S);
  // Safety net: if a worker died right after the last sheet, normalisation still happens.
  setInterval(() => tryNormalise().catch((e) => log('warn', 'normalise check failed', { error: e.message })), 10_000);
  finish(app, S, config.port);
}

import { startConsumer, deadLetter } from '../shared/bus.js';
import { q } from '../shared/db.js';
import { startRelay } from '../shared/outbox.js';
import { getObject, Buckets } from '../shared/storage.js';
import { shouldCrash } from '../shared/faults.js';
import { log } from '../shared/trace.js';
import { scoreSheet, type KeyItem } from '../domain/scoring.js';
import { Streams } from '../domain/events.js';
import { loadKey, tryNormalise } from '../services/scoring/index.js';

const S = 'scoring';
const keyCache = new Map<number, KeyItem[]>(); // key versions are immutable, so caching is safe

/**
 * Score one sheet against one key version.
 * The "image" is a simulated OMR read-out (JSON). Real OMR is out of scope; see solution.md.
 *  - unparseable image  -> CORRUPT, alert raised, nothing behind it is blocked
 *  - unreadable by machine -> REVIEW queue for a person
 *  - otherwise INSERT ... ON CONFLICT DO NOTHING: scoring the same (sheet, key) twice is a no-op
 */
export async function scoreOne(sheetId: string, keyId: number) {
  const sheet = (await q(`SELECT * FROM ${S}.sheets WHERE id=$1`, [sheetId])).rows[0];
  if (!sheet || sheet.status === 'CORRUPT' || sheet.status === 'REVIEW') return 'skipped';
  const done = (await q(`SELECT 1 FROM ${S}.scores WHERE sheet_id=$1 AND key_id=$2`, [sheetId, keyId])).rowCount;
  if (done) return 'already';
  let read: { responses: (string | null)[]; machineReadable: boolean };
  try {
    read = JSON.parse((await getObject(Buckets.sheets, sheet.object_key)).toString('utf8'));
    if (!Array.isArray(read.responses)) throw new Error('no responses');
  } catch (e: any) {
    await q(`UPDATE ${S}.sheets SET status='CORRUPT' WHERE id=$1`, [sheetId]);
    await deadLetter('scoring-worker', { sheetId, keyId }, `corrupt sheet image ${sheetId}: ${e.message}`);
    return 'corrupt';
  }
  if (!read.machineReadable) {
    await q(`UPDATE ${S}.sheets SET status='REVIEW' WHERE id=$1`, [sheetId]);
    return 'review';
  }
  if (!keyCache.has(keyId)) keyCache.set(keyId, await loadKey(keyId));
  const r = scoreSheet(read.responses, keyCache.get(keyId)!);
  await q(
    `INSERT INTO ${S}.scores (sheet_id, key_id, applicant_id, shift, sheet_sha256, raw, correct, wrong, blank, details)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
    [sheetId, keyId, sheet.applicant_id, sheet.shift, sheet.sha256, r.raw, r.correct, r.wrong, r.blank, JSON.stringify(r.details)]);
  await q(`UPDATE ${S}.sheets SET status='SCORED' WHERE id=$1 AND status='RECEIVED'`, [sheetId]);
  return 'scored';
}

export function startScoringWorker() {
  startRelay(S);
  startConsumer({
    group: 'scoring-worker',
    streams: [Streams.scoringJobs],
    batch: 1,
    visibilityMs: 20_000,
    handler: async (env) => {
      const { keyId, sheetIds } = env.data as { keyId: number; sheetIds: string[] };
      const counts: Record<string, number> = {};
      for (const id of sheetIds) {
        const out = await scoreOne(id, keyId);
        counts[out] = (counts[out] ?? 0) + 1;
        if (await shouldCrash('scoringWorkerCrashAfter')) {
          log('warn', 'FAULT INJECTED: scoring worker exiting mid-job');
          process.exit(137);
        }
      }
      log('info', 'scoring job done', { keyId, ...counts });
      await tryNormalise();
    },
  });
}

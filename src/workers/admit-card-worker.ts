import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { startConsumer } from '../shared/bus.js';
import { q, tx } from '../shared/db.js';
import { config } from '../shared/config.js';
import { enqueue, startRelay } from '../shared/outbox.js';
import { putObject, Buckets } from '../shared/storage.js';
import { shouldCrash } from '../shared/faults.js';
import { log } from '../shared/trace.js';
import { Streams } from '../domain/events.js';

const S = 'allocation';

async function renderPdf(card: any): Promise<Buffer> {
  const qr = await QRCode.toBuffer(`${config.publicUrl}/verify/admit-card/${card.id}`, { width: 160 });
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  const chunks: Buffer[] = [];
  doc.on('data', (b) => chunks.push(b));
  const done = new Promise<Buffer>((r) => doc.on('end', () => r(Buffer.concat(chunks))));
  doc.fontSize(18).text('Saptagiri State Recruitment Board', { align: 'center' });
  doc.fontSize(14).text('ADMIT CARD (demo, fictional board)', { align: 'center' }).moveDown();
  doc.rect(400, 130, 120, 140).stroke();
  doc.fontSize(9).text(`photo v${card.photo_version}`, 420, 195);
  doc.fontSize(12).text(`Roll number: ${card.applicant_id}`, 50, 140);
  doc.text(`Name: ${card.name}`);
  doc.text(`Centre: ${card.centre_id} - ${card.centre_name} (${card.district})`);
  doc.text(`Shift: ${card.shift}    Seat: ${card.seat_no}${card.needs_ground_floor ? ' (ground floor)' : ''}${card.needs_scribe ? '    Scribe allowed' : ''}`);
  doc.text(`Card id: ${card.id}  (version ${card.version})`);
  doc.image(qr, 50, 300, { width: 160 });
  doc.fontSize(9).text('Scan the QR code to check this card is still valid.', 50, 470);
  doc.end();
  return done;
}

/**
 * Generates admit cards. Safe to run on many workers and safe to kill at any point:
 *  - the object key is fixed per card version, so re-generating overwrites the same file;
 *  - the card only flips PENDING -> READY once (conditional UPDATE), so nothing is counted twice;
 *  - a job is acked only after all its cards are done; if the worker dies, the job is redelivered.
 */
export async function generateCard(cardId: string) {
  const card = (await q(
    `SELECT a.*, cd.name, cd.needs_ground_floor, cd.needs_scribe, ce.name AS centre_name, ce.district
     FROM ${S}.admit_cards a JOIN ${S}.candidates cd USING (applicant_id) JOIN ${S}.centres ce ON ce.id=a.centre_id WHERE a.id=$1`, [cardId])).rows[0];
  if (!card || card.status !== 'PENDING') return false; // already done, or replaced meanwhile
  const pdf = await renderPdf(card);
  await putObject(Buckets.admitCards, card.object_key, pdf, 'application/pdf');
  return tx(async (c) => {
    const up = await c.query(`UPDATE ${S}.admit_cards SET status='READY', generated_at=now() WHERE id=$1 AND status='PENDING'`, [cardId]);
    if (!up.rowCount) return false;
    await enqueue(c, S, Streams.admitCardIssued, 'admitcard.issued', {
      cardId, applicantId: card.applicant_id, version: card.version, centreId: card.centre_id, shift: card.shift,
    });
    return true;
  });
}

export function startAdmitCardWorker() {
  startRelay(S);
  startConsumer({
    group: 'admit-card-worker',
    // urgent first: a reissued card never waits behind the bulk run
    streams: [Streams.admitCardsUrgent, Streams.admitCardsBulk],
    batch: 1,
    visibilityMs: 20_000,
    handler: async (env) => {
      let made = 0;
      for (const id of env.data.cardIds as string[]) {
        if (await generateCard(id)) made++;
        if (await shouldCrash('admitCardWorkerCrashAfter')) {
          log('warn', 'FAULT INJECTED: admit card worker exiting mid-job');
          process.exit(137);
        }
      }
      log('info', 'admit card job done', { stream: env._stream, cards: env.data.cardIds.length, generated: made });
    },
  });
}

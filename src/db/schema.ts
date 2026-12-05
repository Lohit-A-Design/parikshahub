import { sql } from 'drizzle-orm';
import {
  pgSchema, text, integer, boolean, timestamp, date, jsonb, uuid, numeric, bigserial, serial, primaryKey, uniqueIndex, index, check,
} from 'drizzle-orm/pg-core';

// One Postgres instance, one schema per service. A service only ever queries its own schema;
// everything it knows about other services arrives as events. (In production each schema gets its
// own DB user with grants on that schema only.)

const outboxCols = {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  id: uuid('id').notNull().unique(),
  stream: text('stream').notNull(),
  type: text('type').notNull(),
  v: integer('v').notNull(),
  traceId: text('trace_id').notNull(),
  payload: jsonb('payload').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
};
const inboxCols = {
  consumer: text('consumer').notNull(),
  messageId: text('message_id').notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
};

/* ---------------- applications service ---------------- */
export const apps = pgSchema('applications');
// Ids for self-registered applicants start at A5000001; seeded demo applicants use A0000001 upward.
export const applicantSeq = apps.sequence('applicant_seq', { startWith: 5000001 });

export const applicants = apps.table('applicants', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  dob: date('dob').notNull(),
  phone: text('phone').notNull(),
  districts: text('districts').array().notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
  needsScribe: boolean('needs_scribe').notNull().default(false),
  feeWaiver: boolean('fee_waiver').notNull().default(false),
  photoVersion: integer('photo_version').notNull().default(1),
  status: text('status').notNull(), // REGISTERED | CONFIRMED
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull(),
});

// Invariant 1: one exam-fee payment row per applicant. The gateway order id IS this row's id,
// so retries of "pay" always reuse the same gateway order and can never create a second charge.
export const payments = apps.table('payments', {
  id: uuid('id').primaryKey(),
  applicantId: text('applicant_id').notNull().unique(),
  amount: integer('amount').notNull(),
  status: text('status').notNull(), // INITIATED | CAPTURED | FAILED
  gatewayTxnId: text('gateway_txn_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  capturedAt: timestamp('captured_at', { withTimezone: true }),
}, (t) => [check('payments_status', sql`${t.status} IN ('INITIATED','CAPTURED','FAILED')`)]);

// Everything the gateway ever told us, kept for audit and reconciliation.
export const paymentEvents = apps.table('payment_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  paymentId: uuid('payment_id').notNull(),
  source: text('source').notNull(), // CALLBACK | STATUS_QUERY
  report: text('report').notNull(),
  applied: boolean('applied').notNull(),
  payload: jsonb('payload').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

export const appsOutbox = apps.table('outbox', outboxCols, (t) => [index('apps_outbox_unpublished').on(t.seq).where(sql`published_at IS NULL`)]);
export const appsInbox = apps.table('processed_messages', inboxCols, (t) => [primaryKey({ columns: [t.consumer, t.messageId] })]);

/* ---------------- allocation service (allocation + admit cards) ---------------- */
export const alloc = pgSchema('allocation');

export const centres = alloc.table('centres', {
  id: text('id').primaryKey(),
  district: text('district').notNull(),
  name: text('name').notNull(),
  capacity: integer('capacity').notNull(), // seats per shift
  groundFloorSeats: integer('ground_floor_seats').notNull(),
  active: boolean('active').notNull().default(true),
}, (t) => [check('centre_capacity', sql`${t.capacity} > 0 AND ${t.groundFloorSeats} BETWEEN 0 AND ${t.capacity}`)]);

// Local copy of confirmed applicants, built only from applicant.confirmed events.
export const candidates = alloc.table('candidates', {
  applicantId: text('applicant_id').primaryKey(),
  name: text('name').notNull(),
  districts: text('districts').array().notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull(),
  needsScribe: boolean('needs_scribe').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'string' }).notNull(),
  photoVersion: integer('photo_version').notNull(),
});

export const allocationRuns = alloc.table('allocation_runs', {
  id: serial('id').primaryKey(),
  requestId: text('request_id').notNull().unique(), // idempotent: the same job twice is one run
  status: text('status').notNull(), // RUNNING | DONE
  inputHash: text('input_hash'),
  resultHash: text('result_hash'),
  candidateCount: integer('candidate_count'),
  allocatedCount: integer('allocated_count'),
  unallocated: text('unallocated').array(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

// Invariants 2 + 3, enforced by the database itself, not only by code:
//  - one seat per candidate per run (PK)
//  - one candidate per seat (unique centre/shift/seat)
//  - a seat number can never be above the centre's capacity (CHECK), so a centre cannot be overfilled
export const seatAssignments = alloc.table('seat_assignments', {
  runId: integer('run_id').notNull(),
  applicantId: text('applicant_id').notNull(),
  centreId: text('centre_id').notNull(),
  shift: integer('shift').notNull(),
  seatNo: integer('seat_no').notNull(),
  capacity: integer('capacity').notNull(),
  groundFloor: boolean('ground_floor').notNull(),
  prefRank: integer('pref_rank').notNull(),
}, (t) => [
  primaryKey({ columns: [t.runId, t.applicantId] }),
  uniqueIndex('seat_unique').on(t.runId, t.centreId, t.shift, t.seatNo),
  check('seat_within_capacity', sql`${t.seatNo} BETWEEN 1 AND ${t.capacity}`),
  check('shift_valid', sql`${t.shift} BETWEEN 1 AND 3`),
]);

// Invariant 8: at most one live (non-INVALID) admit card per candidate; replaced cards stay as INVALID.
export const admitCards = alloc.table('admit_cards', {
  id: uuid('id').primaryKey(),
  applicantId: text('applicant_id').notNull(),
  version: integer('version').notNull(),
  runId: integer('run_id').notNull(),
  centreId: text('centre_id').notNull(),
  shift: integer('shift').notNull(),
  seatNo: integer('seat_no').notNull(),
  photoVersion: integer('photo_version').notNull(),
  status: text('status').notNull(), // PENDING | READY | INVALID
  objectKey: text('object_key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  generatedAt: timestamp('generated_at', { withTimezone: true }),
  invalidReason: text('invalid_reason'),
  replacedBy: uuid('replaced_by'),
}, (t) => [
  uniqueIndex('card_version_unique').on(t.applicantId, t.version),
  uniqueIndex('one_live_card').on(t.applicantId).where(sql`status <> 'INVALID'`),
  index('cards_pending').on(t.status),
]);

export const allocOutbox = alloc.table('outbox', outboxCols, (t) => [index('alloc_outbox_unpublished').on(t.seq).where(sql`published_at IS NULL`)]);
export const allocInbox = alloc.table('processed_messages', inboxCols, (t) => [primaryKey({ columns: [t.consumer, t.messageId] })]);

/* ---------------- scoring service (scan ingestion, keys, scoring, normalisation) ---------------- */
export const scoring = pgSchema('scoring');

// Answer keys are versioned data. A new version never overwrites an old one.
export const answerKeys = scoring.table('answer_keys', {
  id: serial('id').primaryKey(),
  shift: integer('shift').notNull(),
  version: integer('version').notNull(),
  stage: text('stage').notNull(), // PROVISIONAL | FINAL
  note: text('note'),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('key_version_unique').on(t.shift, t.version)]);

export const keyItems = scoring.table('key_items', {
  keyId: integer('key_id').notNull(),
  q: integer('q').notNull(),
  correct: text('correct').array().notNull(),
  dropped: boolean('dropped').notNull().default(false),
}, (t) => [primaryKey({ columns: [t.keyId, t.q] })]);

export const batches = scoring.table('batches', {
  id: text('id').primaryKey(), // chosen by the hub; re-sending the same batch id is a no-op
  hubId: text('hub_id').notNull(),
  shift: integer('shift').notNull(),
  expected: integer('expected').notNull(),
  status: text('status').notNull(), // RECEIVING | COMPLETE
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

// Invariant 4: a sheet id exists once, however many times it is uploaded.
export const sheets = scoring.table('sheets', {
  id: text('id').primaryKey(),
  batchId: text('batch_id').notNull(),
  applicantId: text('applicant_id').notNull(),
  shift: integer('shift').notNull(),
  objectKey: text('object_key').notNull(),
  sha256: text('sha256').notNull(),
  status: text('status').notNull(), // RECEIVED | SCORED | REVIEW | CORRUPT
  uploadCount: integer('upload_count').notNull().default(1),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('one_sheet_per_candidate').on(t.applicantId, t.shift), index('sheets_shift').on(t.shift)]);

// Which sheets each batch delivered. A sheet can arrive in more than one batch (a hub re-sends it under a
// new batch id); the sheet itself still exists once.
export const batchSheets = scoring.table('batch_sheets', {
  batchId: text('batch_id').notNull(),
  sheetId: text('sheet_id').notNull(),
}, (t) => [primaryKey({ columns: [t.batchId, t.sheetId] })]);

// Invariant 4 + 5: one score per (sheet, key version), and it records which image hash it read.
export const scores = scoring.table('scores', {
  sheetId: text('sheet_id').notNull(),
  keyId: integer('key_id').notNull(),
  applicantId: text('applicant_id').notNull(),
  shift: integer('shift').notNull(),
  sheetSha256: text('sheet_sha256').notNull(),
  raw: numeric('raw', { precision: 7, scale: 2 }).notNull(),
  correct: integer('correct').notNull(),
  wrong: integer('wrong').notNull(),
  blank: integer('blank').notNull(),
  details: jsonb('details').notNull(),
  scoredAt: timestamp('scored_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.sheetId, t.keyId] }), index('scores_key').on(t.keyId)]);

// Normalisation is versioned data too: which key per shift it used, and the stats it computed.
export const normalisations = scoring.table('normalisations', {
  id: serial('id').primaryKey(),
  keySignature: text('key_signature').notNull().unique(), // e.g. "1:4|2:2|3:3" -> computed once
  keyIds: jsonb('key_ids').notNull(),
  stats: jsonb('stats'),
  status: text('status').notNull(), // COMPUTING | DONE
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const marks = scoring.table('marks', {
  normalisationId: integer('normalisation_id').notNull(),
  applicantId: text('applicant_id').notNull(),
  sheetId: text('sheet_id').notNull(),
  keyId: integer('key_id').notNull(),
  shift: integer('shift').notNull(),
  raw: numeric('raw', { precision: 7, scale: 2 }).notNull(),
  wrong: integer('wrong').notNull(),
  normalised: numeric('normalised', { precision: 8, scale: 2 }).notNull(),
}, (t) => [primaryKey({ columns: [t.normalisationId, t.applicantId] })]);

export const scoringOutbox = scoring.table('outbox', outboxCols, (t) => [index('scoring_outbox_unpublished').on(t.seq).where(sql`published_at IS NULL`)]);
export const scoringInbox = scoring.table('processed_messages', inboxCols, (t) => [primaryKey({ columns: [t.consumer, t.messageId] })]);

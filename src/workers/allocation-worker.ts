import { startConsumer } from '../shared/bus.js';
import { tx } from '../shared/db.js';
import { enqueue, startRelay } from '../shared/outbox.js';
import { log } from '../shared/trace.js';
import { allocate, inputHash, type Centre, type Candidate } from '../domain/allocation.js';
import { Streams } from '../domain/events.js';

const S = 'allocation';

/**
 * Runs an allocation job. The whole run (read inputs, compute, write every seat, mark DONE, announce)
 * is one transaction: if the worker dies halfway, nothing is written and the job is simply redelivered.
 * The same requestId twice is one run (unique request_id), so a duplicated job message does nothing.
 */
export async function runAllocation(requestId: string) {
  return tx(async (c) => {
    const ins = await c.query(`INSERT INTO ${S}.allocation_runs (request_id, status) VALUES ($1,'RUNNING') ON CONFLICT (request_id) DO NOTHING RETURNING id`, [requestId]);
    if (!ins.rowCount) return null; // already done
    const runId: number = ins.rows[0].id;

    const centres: Centre[] = (await c.query(`SELECT id, district, capacity, ground_floor_seats, active FROM ${S}.centres`)).rows.map((r) => ({
      id: r.id, district: r.district, capacity: r.capacity, groundFloorSeats: r.ground_floor_seats, active: r.active,
    }));
    const candidates: Candidate[] = (await c.query(`SELECT applicant_id, districts, needs_ground_floor, needs_scribe, applied_at FROM ${S}.candidates`)).rows.map((r) => ({
      applicantId: r.applicant_id, districts: r.districts, groundFloor: r.needs_ground_floor, scribe: r.needs_scribe, appliedAt: new Date(r.applied_at).toISOString(),
    }));

    const t0 = Date.now();
    const result = allocate(centres, candidates);
    const capacity = new Map(centres.map((ce) => [ce.id, ce.capacity]));

    for (let i = 0; i < result.seats.length; i += 5000) {
      const part = result.seats.slice(i, i + 5000);
      await c.query(
        `INSERT INTO ${S}.seat_assignments (run_id, applicant_id, centre_id, shift, seat_no, capacity, ground_floor, pref_rank)
         SELECT $1, * FROM unnest($2::text[], $3::text[], $4::int[], $5::int[], $6::int[], $7::bool[], $8::int[])`,
        [runId, part.map((s) => s.applicantId), part.map((s) => s.centreId), part.map((s) => s.shift), part.map((s) => s.seatNo),
          part.map((s) => capacity.get(s.centreId)), part.map((s) => s.groundFloor), part.map((s) => s.prefRank)]);
    }
    await c.query(
      `UPDATE ${S}.allocation_runs SET status='DONE', input_hash=$2, result_hash=$3, candidate_count=$4, allocated_count=$5, unallocated=$6, finished_at=now() WHERE id=$1`,
      [runId, inputHash(centres, candidates), result.resultHash, candidates.length, result.seats.length, result.unallocated]);
    await enqueue(c, S, Streams.allocationCompleted, 'allocation.completed', {
      runId, resultHash: result.resultHash, allocated: result.seats.length, unallocated: result.unallocated.length,
    });
    log('info', 'allocation run done', { runId, candidates: candidates.length, allocated: result.seats.length, unallocated: result.unallocated.length, ms: Date.now() - t0 });
    return runId;
  });
}

export function startAllocationWorker() {
  startRelay(S);
  // Visibility is long: a 9-lakh run takes a while and must not be stolen by another worker mid-run.
  startConsumer({
    group: 'allocation-worker',
    streams: [Streams.allocationJobs],
    visibilityMs: 10 * 60_000,
    batch: 1,
    handler: async (env) => {
      await runAllocation(env.data.requestId);
    },
  });
}

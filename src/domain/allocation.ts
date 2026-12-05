import { createHash } from 'node:crypto';

export type Centre = { id: string; district: string; capacity: number; groundFloorSeats: number; active: boolean };
export type Candidate = { applicantId: string; districts: string[]; groundFloor: boolean; scribe: boolean; appliedAt: string };
export type Seat = { applicantId: string; centreId: string; shift: number; seatNo: number; groundFloor: boolean; prefRank: number };

export const SHIFTS = [1, 2, 3];

type Slot = { centreId: string; district: string; shift: number; capacity: number; gf: number; usedGf: number; usedOther: number };
const free = (s: Slot) => s.capacity - s.usedGf - s.usedOther;

/**
 * Deterministic seat allocation. A pure function: no clock, no randomness, no I/O.
 * Same centres + same candidates => byte-identical result (checked by resultHash).
 *
 * Rules (see docs/solution.md, "Allocation"):
 *  1. Candidates are processed in application time order (ties: applicant id).
 *  2. Candidates who need a ground-floor seat go first, in that same order, because their need must be
 *     met and ground-floor seats are scarce. Seats 1..groundFloorSeats of each centre/shift are ground floor.
 *  3. Each candidate gets the first of their 3 preferred districts that still has a suitable seat.
 *     Inside a district, the centre/shift with the most free seats is chosen (ties: centre id, shift),
 *     which spreads candidates instead of packing the first centre.
 *  4. Seat numbers never exceed capacity; the database enforces this again with a CHECK constraint.
 *  5. A candidate with no seat in any preferred district is reported as unallocated, never placed
 *     in a district they did not choose.
 */
export function allocate(centres: Centre[], candidates: Candidate[]) {
  const slots: Slot[] = [];
  for (const c of [...centres].filter((c) => c.active).sort((a, b) => cmp(a.id, b.id)))
    for (const shift of SHIFTS)
      slots.push({ centreId: c.id, district: c.district, shift, capacity: c.capacity, gf: Math.min(c.groundFloorSeats, c.capacity), usedGf: 0, usedOther: 0 });

  const byDistrict = new Map<string, Slot[]>();
  for (const s of slots) (byDistrict.get(s.district) ?? byDistrict.set(s.district, []).get(s.district)!).push(s);

  const ordered = [...candidates].sort((a, b) => cmp(a.appliedAt, b.appliedAt) || cmp(a.applicantId, b.applicantId));
  const seats: Seat[] = [];
  const unallocated: string[] = [];

  const place = (cand: Candidate, needGf: boolean) => {
    for (let rank = 0; rank < cand.districts.length; rank++) {
      const pool = byDistrict.get(cand.districts[rank]) ?? [];
      let best: Slot | null = null;
      for (const s of pool) {
        const ok = needGf ? s.usedGf < s.gf : free(s) > 0;
        if (!ok) continue;
        const room = needGf ? s.gf - s.usedGf : free(s);
        const bestRoom = best ? (needGf ? best.gf - best.usedGf : free(best)) : -1;
        if (room > bestRoom) best = s; // pool is already in (centre id, shift) order, so ties keep the first
      }
      if (!best) continue;
      let seatNo: number;
      let gf: boolean;
      if (needGf || best.gf + best.usedOther >= best.capacity) {
        // ground-floor seat (accessibility, or the only seats left)
        seatNo = ++best.usedGf;
        gf = true;
      } else {
        seatNo = best.gf + ++best.usedOther;
        gf = false;
      }
      seats.push({ applicantId: cand.applicantId, centreId: best.centreId, shift: best.shift, seatNo, groundFloor: gf, prefRank: rank + 1 });
      return true;
    }
    return false;
  };

  for (const c of ordered.filter((c) => c.groundFloor)) if (!place(c, true)) unallocated.push(c.applicantId);
  for (const c of ordered.filter((c) => !c.groundFloor)) if (!place(c, false)) unallocated.push(c.applicantId);

  seats.sort((a, b) => cmp(a.applicantId, b.applicantId));
  unallocated.sort(cmp);
  return { seats, unallocated, resultHash: resultHash(seats, unallocated) };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function resultHash(seats: Seat[], unallocated: string[]) {
  const h = createHash('sha256');
  for (const s of seats) h.update(`${s.applicantId}|${s.centreId}|${s.shift}|${s.seatNo}\n`);
  for (const u of unallocated) h.update(`U|${u}\n`);
  return h.digest('hex');
}

export function inputHash(centres: Centre[], candidates: Candidate[]) {
  const h = createHash('sha256');
  for (const c of [...centres].sort((a, b) => cmp(a.id, b.id))) h.update(JSON.stringify(c));
  for (const c of [...candidates].sort((a, b) => cmp(a.applicantId, b.applicantId))) h.update(JSON.stringify(c));
  return h.digest('hex');
}

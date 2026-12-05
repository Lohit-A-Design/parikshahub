import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { allocate, type Centre, type Candidate } from '../src/domain/allocation.js';

const D = ['D01', 'D02', 'D03', 'D04'];

const centreArb = fc.record({
  district: fc.constantFrom(...D),
  capacity: fc.integer({ min: 1, max: 12 }),
  gfShare: fc.integer({ min: 0, max: 100 }),
  active: fc.boolean(),
});
const candArb = fc.record({
  prefs: fc.shuffledSubarray(D, { minLength: 3, maxLength: 3 }),
  groundFloor: fc.boolean(),
  scribe: fc.boolean(),
  at: fc.integer({ min: 0, max: 1000 }),
});

const build = (cs: any[], ps: any[]) => {
  const centres: Centre[] = cs.map((c, i) => ({ id: `C${i}`, district: c.district, capacity: c.capacity, groundFloorSeats: Math.floor((c.capacity * c.gfShare) / 100), active: c.active }));
  const candidates: Candidate[] = ps.map((p, i) => ({ applicantId: `A${String(i).padStart(4, '0')}`, districts: p.prefs, groundFloor: p.groundFloor, scribe: p.scribe, appliedAt: new Date(1e12 + p.at * 1000).toISOString() }));
  return { centres, candidates };
};

describe('allocation (invariants 2 and 3, checked over random inputs)', () => {
  it('never overfills, one seat per candidate, needs met, deterministic under any input order', () => {
    fc.assert(
      fc.property(fc.array(centreArb, { minLength: 1, maxLength: 12 }), fc.array(candArb, { maxLength: 150 }), fc.integer(), (cs, ps, shuffleSeed) => {
        const { centres, candidates } = build(cs, ps);
        const r = allocate(centres, candidates);
        const byId = new Map(centres.map((c) => [c.id, c]));
        const seatKeys = new Set<string>();
        const perSlot = new Map<string, number>();
        const seen = new Set<string>();
        for (const s of r.seats) {
          const c = byId.get(s.centreId)!;
          expect(c.active).toBe(true);
          expect(s.seatNo).toBeGreaterThanOrEqual(1);
          expect(s.seatNo).toBeLessThanOrEqual(c.capacity); // invariant 2
          const k = `${s.centreId}|${s.shift}|${s.seatNo}`;
          expect(seatKeys.has(k)).toBe(false); // one candidate per seat
          seatKeys.add(k);
          const slot = `${s.centreId}|${s.shift}`;
          perSlot.set(slot, (perSlot.get(slot) ?? 0) + 1);
          expect(perSlot.get(slot)!).toBeLessThanOrEqual(c.capacity);
          expect(seen.has(s.applicantId)).toBe(false); // invariant 3: one seat each
          seen.add(s.applicantId);
          const cand = candidates.find((x) => x.applicantId === s.applicantId)!;
          expect(cand.districts).toContain(c.district); // only districts they chose
          if (cand.groundFloor) {
            expect(s.groundFloor).toBe(true); // accessibility need met
            expect(s.seatNo).toBeLessThanOrEqual(c.groundFloorSeats);
          }
        }
        expect(r.seats.length + r.unallocated.length).toBe(candidates.length);
        // determinism: same data in a different order gives the identical result
        const shuffled = [...candidates].sort((a, b) => ((a.applicantId.charCodeAt(4) * 31 + shuffleSeed) % 7) - ((b.applicantId.charCodeAt(4) * 31 + shuffleSeed) % 7));
        expect(allocate([...centres].reverse(), shuffled).resultHash).toBe(r.resultHash);
      }),
      { numRuns: 300 },
    );
  });

  it('earlier applicants get their first preference before later ones', () => {
    const { centres, candidates } = build(
      [{ district: 'D01', capacity: 1, gfShare: 0, active: true }],
      [{ prefs: ['D01', 'D02', 'D03'], groundFloor: false, scribe: false, at: 5 }, { prefs: ['D01', 'D02', 'D03'], groundFloor: false, scribe: false, at: 1 }],
    );
    // one centre x 3 shifts = 3 seats, both fit; with capacity reduced to 1 shift only the earlier one would
    const r = allocate(centres.map((c) => ({ ...c })), candidates);
    expect(r.seats.length).toBe(2);
    const tiny = allocate([{ id: 'C0', district: 'D01', capacity: 1, groundFloorSeats: 0, active: true }], [...candidates, { ...candidates[0], applicantId: 'A9', appliedAt: new Date(2e12).toISOString() }, { ...candidates[0], applicantId: 'A8', appliedAt: new Date(3e12).toISOString() }]);
    expect(tiny.unallocated).toEqual(['A8']); // latest applicant misses out
  });

  it('a cancelled (inactive) centre receives nobody', () => {
    const r = allocate([{ id: 'C0', district: 'D01', capacity: 5, groundFloorSeats: 5, active: false }], [{ applicantId: 'A1', districts: ['D01', 'D02', 'D03'], groundFloor: false, scribe: false, appliedAt: '2026-01-01T00:00:00Z' }]);
    expect(r.seats).toEqual([]);
    expect(r.unallocated).toEqual(['A1']);
  });
});

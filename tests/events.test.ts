import { describe, it, expect } from 'vitest';
import { upcast } from '../src/domain/events.js';

describe('event versioning', () => {
  it('a v1 applicant.confirmed is read as v2 by new consumers', () => {
    const v1 = { id: 'x', type: 'applicant.confirmed', v: 1, occurredAt: '', traceId: 't', data: { applicantId: 'A1', districtPrefs: ['D01', 'D02', 'D03'], needsGroundFloor: true, needsScribe: false, appliedAt: 'z' } };
    const e = upcast(v1);
    expect(e.v).toBe(2);
    expect(e.data).toMatchObject({ districts: ['D01', 'D02', 'D03'], accessibility: { groundFloor: true, scribe: false }, photoVersion: 1 });
  });
  it('a v2 event passes through untouched', () => {
    const v2 = { id: 'y', type: 'applicant.confirmed', v: 2, occurredAt: '', traceId: 't', data: { a: 1 } };
    expect(upcast(v2)).toBe(v2);
  });
});

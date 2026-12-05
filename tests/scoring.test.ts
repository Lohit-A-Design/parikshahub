import { describe, it, expect } from 'vitest';
import { scoreSheet, explainChange, type KeyItem } from '../src/domain/scoring.js';
import { normalise, round2 } from '../src/domain/normalise.js';

const key: KeyItem[] = [
  { q: 1, correct: ['A'], dropped: false },
  { q: 2, correct: ['B'], dropped: false },
  { q: 3, correct: ['C', 'D'], dropped: false }, // two correct answers
  { q: 4, correct: ['A'], dropped: true }, // dropped
];

describe('scoring', () => {
  it('+1 correct, -0.25 wrong, 0 blank, any of several answers, dropped gives everyone +1', () => {
    expect(scoreSheet(['A', 'C', 'D', null], key)).toMatchObject({ raw: 1 - 0.25 + 1 + 1, correct: 2, wrong: 1, blank: 0 });
    expect(scoreSheet([null, null, null, null], key).raw).toBe(1); // blank everywhere still gets the dropped mark
    expect(scoreSheet(['B', 'A', 'A', 'B'], key).raw).toBe(-0.75 + 1);
  });
  it('quarter marks never drift', () => {
    const big: KeyItem[] = Array.from({ length: 150 }, (_, i) => ({ q: i + 1, correct: ['A'], dropped: false }));
    expect(scoreSheet(Array(150).fill('B'), big).raw).toBe(-37.5);
  });
  it('explains exactly the questions whose mark moved', () => {
    const newKey = key.map((k) => (k.q === 1 ? { ...k, correct: ['B'] } : k.q === 2 ? { ...k, dropped: true } : k));
    const sheet = ['A', 'A', 'C', null];
    const ch = explainChange(scoreSheet(sheet, key).details, scoreSheet(sheet, newKey).details, key, newKey);
    expect(ch.map((c) => c.q)).toEqual([1, 2]);
    expect(ch[0]).toMatchObject({ from: 1, to: -0.25 });
    expect(ch[1].reason).toMatch(/dropped/);
  });
});

describe('normalisation', () => {
  it('matches the formula and rounds to 2 decimals', () => {
    const rows = [
      { applicantId: 'a', shift: 1, raw: 10 }, { applicantId: 'b', shift: 1, raw: 20 },
      { applicantId: 'c', shift: 2, raw: 30 }, { applicantId: 'd', shift: 2, raw: 50 },
    ];
    const { marks, stats } = normalise(rows);
    const o = stats.overall;
    const s1 = stats.shifts[1];
    expect(marks[0].normalised).toBe(round2(((10 - s1.mean) / s1.sd) * o.sd + o.mean));
    // a shift of identical scores maps to the overall mean, not NaN
    const flat = normalise([{ applicantId: 'x', shift: 1, raw: 5 }, { applicantId: 'y', shift: 1, raw: 5 }, { applicantId: 'z', shift: 2, raw: 9 }]);
    expect(flat.marks[0].normalised).toBe(round2(flat.stats.overall.mean));
  });
});

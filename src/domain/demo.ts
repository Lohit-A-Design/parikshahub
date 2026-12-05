import type { KeyItem } from './scoring.js';

/** Seeded PRNG (mulberry32): the scenario runner and simulators are repeatable from a seed. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const OPTIONS = ['A', 'B', 'C', 'D'];
export const QUESTIONS = 150;
export const DISTRICTS = Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);

/** The demo provisional key for a shift (different paper per shift). */
export function demoKey(shift: number): KeyItem[] {
  const r = rng(1000 + shift);
  return Array.from({ length: QUESTIONS }, (_, i) => ({ q: i + 1, correct: [OPTIONS[Math.floor(r() * 4)]], dropped: false }));
}

export const applicantId = (n: number) => `A${String(n).padStart(7, '0')}`;

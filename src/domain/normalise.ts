export type RawRow = { applicantId: string; shift: number; raw: number };
type Stat = { n: number; mean: number; sd: number };

const stat = (xs: number[]): Stat => {
  const n = xs.length;
  const mean = n ? xs.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n ? Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / n) : 0; // population SD
  return { n, mean, sd };
};

export const round2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

/**
 * normalised = (raw - shift mean) / shift SD * overall SD + overall mean, rounded to 2 decimals.
 * Decision: if a shift's SD is 0 (everyone scored the same), every candidate in it gets the overall mean.
 */
export function normalise(rows: RawRow[]) {
  const overall = stat(rows.map((r) => r.raw));
  const shifts: Record<number, Stat> = {};
  for (const s of [...new Set(rows.map((r) => r.shift))]) shifts[s] = stat(rows.filter((r) => r.shift === s).map((r) => r.raw));
  const marks = rows.map((r) => {
    const s = shifts[r.shift];
    const z = s.sd === 0 ? 0 : (r.raw - s.mean) / s.sd;
    return { ...r, normalised: round2(z * overall.sd + overall.mean) };
  });
  return { marks, stats: { overall, shifts } };
}

export type KeyItem = { q: number; correct: string[]; dropped: boolean };
export type Response = string | null;
export type QuestionMark = { q: number; r: Response; m: number }; // m in marks: 1, -0.25, 0

/**
 * Score one sheet against one answer key version.
 *  correct +1, wrong -0.25, blank 0.
 *  A dropped question gives +1 to everyone, whatever they marked (blank included).
 *  A question with several correct answers accepts any of them.
 * Marks are added in quarter-points (integers) so floating point never drifts.
 */
export function scoreSheet(responses: Response[], key: KeyItem[]) {
  let quarters = 0;
  let correct = 0;
  let wrong = 0;
  let blank = 0;
  const details: QuestionMark[] = [];
  for (const item of key) {
    const r = responses[item.q - 1] ?? null;
    let m4: number;
    if (item.dropped) m4 = 4;
    else if (r === null) { m4 = 0; blank++; }
    else if (item.correct.includes(r)) { m4 = 4; correct++; }
    else { m4 = -1; wrong++; }
    quarters += m4;
    details.push({ q: item.q, r, m: m4 / 4 });
  }
  return { raw: quarters / 4, correct, wrong, blank, details };
}

/** Why did marks change between two key versions? One line per question whose mark moved. */
export function explainChange(before: QuestionMark[], after: QuestionMark[], oldKey: KeyItem[], newKey: KeyItem[]) {
  const out: { q: number; from: number; to: number; reason: string }[] = [];
  for (let i = 0; i < after.length; i++) {
    const a = after[i];
    const b = before.find((x) => x.q === a.q);
    if (!b || b.m === a.m) continue;
    const nk = newKey.find((k) => k.q === a.q)!;
    const ok = oldKey.find((k) => k.q === a.q)!;
    const reason = nk.dropped
      ? `question ${a.q} was dropped: everyone gets +1`
      : `answer key for question ${a.q} changed from ${ok.correct.join('/')} to ${nk.correct.join('/')}; you marked ${a.r ?? 'nothing'}`;
    out.push({ q: a.q, from: b.m, to: a.m, reason });
  }
  return out;
}

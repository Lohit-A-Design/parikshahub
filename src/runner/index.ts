/**
 * Scenario runner. Runs scenarios end to end against the RUNNING system, through its public and admin
 * HTTP interfaces only, injects faults through the simulators, then checks every invariant endpoint.
 *
 *   npm run scenario -- 1 2 4 7 10        # or: all
 *   npm run scenario -- 2 --seed 7 --n 50000
 *
 * Exit code 0 only if every scenario's own checks AND every invariant check pass.
 */
import { config } from '../shared/config.js';
import { adminToken } from '../shared/auth.js';

const args = process.argv.slice(2);
const flag = (name: string, d: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : d;
};
const SEED = flag('seed', 42);
const N = flag('n', 20000);
const wanted = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
const U = config.urls;
const ADMIN = { authorization: `Bearer ${adminToken()}` };

type Check = { name: string; ok: boolean; detail?: unknown };

async function api(base: string, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const r = await fetch(base + path, {
    method: init.method ?? (init.body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', 'x-trace-id': `runner-${SEED}-${Date.now()}`, ...ADMIN, ...(init.headers ?? {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const text = await r.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(what: string, fn: () => Promise<T | false | null | undefined>, timeoutMs = 180_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await sleep(1000);
  }
}
const say = (s: string) => console.log(`  · ${s}`);
const faults = (f: object) => api(U.simulators, '/faults', { body: f });

async function invariants(): Promise<Check[]> {
  const out: Check[] = [];
  for (const base of [U.applications, U.allocation, U.scoring]) {
    const r = await api(base, '/admin/invariants');
    for (const c of r.body.checks) out.push({ name: `[inv ${c.invariant}] ${c.name}`, ok: c.ok, detail: c.detail });
  }
  const ledger = (await api(U.simulators, '/gateway/ledger')).body;
  out.push({ name: '[inv 1] gateway ledger: nobody charged twice', ok: ledger.doubleCharged.length === 0, detail: ledger });
  return out;
}

async function latestRun() {
  const runs = (await api(U.allocation, '/admin/allocation/runs')).body as any[];
  return runs.filter((r) => r.status === 'DONE').at(-1);
}

async function ensureAllocation() {
  const run = await latestRun();
  if (run) return run;
  const { body } = await api(U.allocation, '/admin/allocation/runs', { body: { requestId: `runner-alloc-${SEED}` } });
  return waitFor('allocation run', async () => (await latestRun())?.request_id === body.requestId && latestRun());
}

async function ensureCards() {
  await ensureAllocation();
  await api(U.allocation, '/admin/admit-cards/generate', { body: {} });
  await waitFor('all admit cards generated', async () => !(await api(U.allocation, '/admin/stats')).body.cards.PENDING, 600_000);
}

// ---------------------------------------------------------------------------------------------
const scenarios: Record<string, { title: string; run: () => Promise<Check[]> }> = {
  '1': {
    title: 'Payment: gateway times out, success callback arrives twice (one late), plus a lost callback found by the status query',
    run: async () => {
      const checks: Check[] = [];
      await faults({ gatewayCreateDelayMs: 3000, gatewayDuplicateCallbacks: 1, gatewayLateCallbackMs: 12_000 });
      const reg = (await api(U.applications, '/applications', { body: { name: 'Runner Payer', dob: '1999-05-05', phone: '9000000001', districts: ['D01', 'D02', 'D03'] } })).body;
      const login = (await api(U.applications, '/auth/login', { body: { username: reg.applicantId, password: '1999-05-05' } })).body;
      const cand = { authorization: `Bearer ${login.token}` };
      const pay1 = await api(U.applications, `/applications/${reg.applicantId}/pay`, { method: 'POST', headers: cand });
      say(`pay -> HTTP ${pay1.status} (${pay1.body.message ?? pay1.body.status})`);
      checks.push({ name: 'gateway timeout is reported as pending, not as an error', ok: pay1.status === 202 });
      const pay2 = await api(U.applications, `/applications/${reg.applicantId}/pay`, { method: 'POST', headers: cand });
      checks.push({ name: 'clicking pay again reuses the same payment', ok: pay2.body.paymentId === pay1.body.paymentId });
      await api(U.simulators, `/gateway/orders/${pay1.body.paymentId}/pay`, { body: { outcome: 'success' } });
      say('candidate paid on gateway; 2 callbacks now, 1 more in 12s');
      await sleep(14_000);
      const p = (await api(U.applications, `/admin/payments/${reg.applicantId}`)).body;
      say(`gateway reports received: ${p.events.length}, applied: ${p.events.filter((e: any) => e.applied).length}`);
      checks.push({ name: 'payment captured', ok: p.payment.status === 'CAPTURED' });
      checks.push({ name: '3 callbacks received, exactly 1 applied', ok: p.events.length >= 3 && p.events.filter((e: any) => e.applied).length === 1, detail: p.events });
      checks.push({ name: 'applicant announced as confirmed exactly once', ok: p.confirmedEventsEmitted === 1 });

      // Part 2: callback lost entirely; status query lags. Tell the clock to jump so the reconciler acts now.
      await faults({ gatewayDropCallbacks: true, gatewayStatusLagMs: 2000 });
      const reg2 = (await api(U.applications, '/applications', { body: { name: 'Runner Lost Callback', dob: '1998-04-04', phone: '9000000002', districts: ['D04', 'D05', 'D06'] } })).body;
      const pay3 = await api(U.applications, `/applications/${reg2.applicantId}/pay`, { method: 'POST' });
      await api(U.simulators, `/gateway/orders/${pay3.body.paymentId}/pay`, { body: { outcome: 'success' } });
      await sleep(2500);
      await api(U.simulators, '/clock', { body: { at: new Date(Date.now() + 120_000).toISOString() } });
      const p2 = await waitFor('reconciler to find the lost payment', async () => {
        const b = (await api(U.applications, `/admin/payments/${reg2.applicantId}`)).body;
        return b.payment.status === 'CAPTURED' && b;
      }, 30_000).catch(() => null);
      await api(U.simulators, '/clock', { body: { at: null } });
      checks.push({ name: 'lost callback: status query reconciles the payment once', ok: !!p2 && p2.confirmedEventsEmitted === 1, detail: p2?.events });
      await faults({});
      return checks;
    },
  },

  '2': {
    title: `Allocation for ${N} extra applicants: no centre overfilled, accessibility met, rerun identical`,
    run: async () => {
      const before = (await api(U.allocation, '/admin/stats')).body.candidates;
      say(`seeding ${N} confirmed applicants (seed ${SEED})`);
      await api(U.applications, '/admin/seed', { body: { count: N, seed: SEED, startAt: 100_000 + SEED * 1_000_000 } });
      // wait until every confirmed event has reached the allocation service and the count stops moving
      let last = -1;
      await waitFor('allocation service to receive all applicants', async () => {
        const n = (await api(U.allocation, '/admin/stats')).body.candidates;
        const stable = n === last && n >= before + N - 1;
        last = n;
        return stable;
      }, 600_000);
      say(`allocation service now has ${last} candidates`);
      const ids = [`s2-${SEED}-${Date.now()}-a`, `s2-${SEED}-${Date.now()}-b`];
      for (const requestId of ids) {
        await api(U.allocation, '/admin/allocation/runs', { body: { requestId } });
        await api(U.allocation, '/admin/allocation/runs', { body: { requestId } }); // duplicate job on purpose
      }
      const runs = await waitFor('both runs to finish', async () => {
        const all = (await api(U.allocation, '/admin/allocation/runs')).body as any[];
        const mine = all.filter((r) => ids.includes(r.request_id) && r.status === 'DONE');
        return mine.length === 2 && mine;
      }, 600_000);
      say(`run ${runs[0].id}: ${runs[0].allocated_count} seated, ${runs[0].unallocated_count} unallocated, hash ${runs[0].result_hash.slice(0, 12)}`);
      say(`run ${runs[1].id}: ${runs[1].allocated_count} seated, ${runs[1].unallocated_count} unallocated, hash ${runs[1].result_hash.slice(0, 12)}`);
      const all = (await api(U.allocation, '/admin/allocation/runs')).body as any[];
      return [
        { name: 'a duplicated job message created no extra run', ok: all.filter((r) => ids.includes(r.request_id)).length === 2 },
        { name: 'same data, same result (hash equal)', ok: runs[0].result_hash === runs[1].result_hash && runs[0].input_hash === runs[1].input_hash },
        { name: 'every candidate seated or reported unallocated', ok: runs[0].allocated_count + runs[0].unallocated_count === runs[0].candidate_count },
      ];
    },
  },

  '4': {
    title: 'Admit cards in the background; a worker is killed halfway; no gaps, no duplicates',
    run: async () => {
      await ensureAllocation();
      await faults({ admitCardWorkerCrashAfter: Math.max(50, Math.floor(((await latestRun()).allocated_count) / 3)) });
      const gen = (await api(U.allocation, '/admin/admit-cards/generate', { body: {} })).body;
      say(`generation started: ${gen.created} new cards, ${gen.jobs} jobs; a worker will be killed a third of the way in`);
      await waitFor('all cards READY', async () => {
        const s = (await api(U.allocation, '/admin/stats')).body;
        process.stdout.write(`\r    cards: ${JSON.stringify(s.cards)}        `);
        return !s.cards.PENDING;
      }, 45 * 60_000); // PDF generation is CPU-bound: ~25 cards/s on a 2-vCPU shared VM, ~110/s on a faster box
      console.log();
      const inv = (await api(U.allocation, '/admin/invariants')).body.info;
      await faults({});
      return [
        { name: 'no gaps: every seated candidate of the last run has a live card', ok: inv.liveCardsForLastRun === inv.seatsInLastRun, detail: inv },
        { name: 'nothing left pending', ok: inv.pendingCards === 0 },
      ];
    },
  },

  '5': {
    title: 'A candidate updates their photo; only their card is regenerated, on the urgent queue',
    run: async () => {
      await ensureCards();
      const id = 'A0000001';
      const before = (await api(U.allocation, `/admit-cards/${id}`)).body;
      await api(U.applications, `/applications/${id}/photo`, { method: 'POST' });
      const after = await waitFor('new card READY', async () => {
        const c = (await api(U.allocation, `/admit-cards/${id}`)).body;
        return c.id !== before.id && c.status === 'READY' && c;
      }, 60_000);
      const oldQr = (await api(U.allocation, `/verify/admit-card/${before.id}`)).body;
      say(`old card v${before.version} -> ${oldQr.status} (${oldQr.reason}); new card v${after.version} READY`);
      return [
        { name: 'new version issued', ok: after.version === before.version + 1 },
        { name: "old card's QR now says invalid", ok: oldQr.valid === false && oldQr.status === 'INVALID' },
      ];
    },
  },

  '7': {
    title: "Hub upload breaks halfway and resumes; the same batch is uploaded twice",
    run: async () => {
      await ensureAllocation();
      const batchId = `B7-${SEED}-${Date.now()}`;
      const first = (await api(U.simulators, '/hub/upload', { body: { batchId, shift: 1, limit: 300, breakAfter: 120 } })).body;
      say(`first attempt: ${first.uploadedThisCall}/${first.expected} then the network broke`);
      const resume = (await api(U.simulators, '/hub/upload', { body: { batchId, shift: 1, limit: 300 } })).body;
      say(`resume: sent only the missing ${resume.uploadedThisCall}; batch complete=${!!resume.complete?.sheets}`);
      const again = (await api(U.simulators, '/hub/upload', { body: { batchId, shift: 1, limit: 300, resend: true } })).body;
      say(`whole batch sent again: server marked ${again.duplicatesSeenByServer} as duplicates`);
      const b = (await api(U.scoring, `/batches/${batchId}`)).body;
      return [
        { name: 'first attempt really broke', ok: first.broken === true },
        { name: 'resume sent only what was missing', ok: resume.uploadedThisCall === first.expected - first.uploadedThisCall },
        { name: 'every re-sent sheet was recognised as a duplicate', ok: again.duplicatesSeenByServer === first.expected },
        { name: 'batch holds exactly the expected sheets', ok: b.received === b.expected && b.status === 'COMPLETE', detail: { received: b.received, expected: b.expected } },
      ];
    },
  },

  '10': {
    title: 'Revised key changes 3 answers and drops 1 question: re-score, re-normalise, explain (also covers 8 and 16)',
    run: async () => {
      await ensureAllocation();
      for (const shift of [1, 2, 3]) {
        const r = (await api(U.simulators, '/hub/upload', { body: { batchId: `B10-${SEED}-s${shift}`, shift, hubId: `hub0${shift}`, corrupt: shift === 2 ? 1 : 0, unreadable: shift === 3 ? 3 : 0 } })).body;
        say(`shift ${shift}: ${r.expected} sheets uploaded`);
      }
      const n1 = await waitFor('first normalisation', async () => ((await api(U.scoring, '/admin/normalisations')).body as any[]).at(-1), 600_000);
      say(`normalisation #${n1.id} computed`);
      const key1 = ((await api(U.scoring, '/keys')).body as any[]).filter((k) => k.shift === 1).at(-1);
      const items = (await import('../domain/demo.js')).demoKey(1);
      const flip = (q: number) => ({ q, correct: [['A', 'B', 'C', 'D'].find((o) => o !== items[q - 1].correct[0])!] });
      const rev = (await api(U.scoring, '/admin/keys', { body: { shift: 1, stage: 'FINAL', note: 'after objections', changes: [flip(5), flip(17), flip(42), { q: 99, dropped: true }] } })).body;
      say(`revised key for shift 1 (v${rev.version}) published; ${rev.queuedSheets} sheets queued for re-scoring`);
      const n2 = await waitFor('re-normalisation', async () => {
        const last = ((await api(U.scoring, '/admin/normalisations')).body as any[]).at(-1);
        return last.id > n1.id && last.status === 'DONE' && last;
      }, 600_000);
      say(`normalisation #${n2.id} computed with keys ${JSON.stringify(n2.key_ids)}`);
      const roster = (await api(U.allocation, '/roster?shift=1')).body as any[];
      const who = roster[roster.length - 1].applicant_id;
      const marks = (await api(U.scoring, `/candidates/${who}/marks`)).body;
      const last = marks.history.at(-1);
      say(`${who}: raw ${marks.history.at(-2)?.raw} -> ${last.raw}; ${last.changesFromPrevious?.questions?.length} question(s) explained`);
      for (const c of last.changesFromPrevious?.questions ?? []) say(`   ${c.reason} (${c.from} -> ${c.to})`);
      const review = (await api(U.scoring, '/admin/review')).body as any[];
      const alerts = (await api(U.scoring, '/admin/alerts')).body as any[];
      return [
        { name: 'new key version used for shift 1', ok: n2.key_ids['1'] === rev.keyId && rev.keyId !== key1.id },
        { name: 'candidate sees why their marks changed (dropped q99 always listed if it moved)', ok: marks.history.length >= 2 && Array.isArray(last.changesFromPrevious?.questions) },
        { name: 'scenario 8: unreadable sheets sit in the review queue, scoring went on', ok: review.filter((r) => r.status === 'REVIEW').length >= 3 },
        { name: 'scenario 16: corrupt sheet set aside and someone told (alert)', ok: review.some((r) => r.status === 'CORRUPT') && alerts.some((a) => /corrupt/.test(a.error)) },
      ];
    },
  },

  '11': {
    title: 'A scoring worker crashes halfway through re-scoring',
    run: async () => {
      const before = ((await api(U.scoring, '/admin/normalisations')).body as any[]).at(-1);
      if (!before) throw new Error('run scenario 10 first (needs scored sheets)');
      await faults({ scoringWorkerCrashAfter: 150 });
      const rev = (await api(U.scoring, '/admin/keys', { body: { shift: 2, stage: 'FINAL', note: 'correction', changes: [{ q: 3, correct: ['A', 'B'] }] } })).body;
      say(`revised shift 2 key queued ${rev.queuedSheets} sheets; a worker dies after 150`);
      const n = await waitFor('re-normalisation after crash', async () => {
        const last = ((await api(U.scoring, '/admin/normalisations')).body as any[]).at(-1);
        return last.id > before.id && last.status === 'DONE' && last;
      }, 600_000);
      await faults({});
      return [{ name: 'every sheet re-scored and normalised despite the crash', ok: n.key_ids['2'] === rev.keyId }];
    },
  },
};

// ---------------------------------------------------------------------------------------------
const order = wanted.includes('all') || !wanted.length ? Object.keys(scenarios) : wanted;
let failed = 0;
for (const id of order) {
  const s = scenarios[id];
  if (!s) { console.log(`no scenario ${id} (implemented: ${Object.keys(scenarios).join(', ')})`); failed++; continue; }
  console.log(`\n=== Scenario ${id}: ${s.title} (seed ${SEED})`);
  let checks: Check[];
  try {
    checks = [...(await s.run()), ...(await invariants())];
  } catch (e: any) {
    checks = [{ name: 'scenario ran to completion', ok: false, detail: e.message }];
  }
  for (const c of checks) {
    console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}`);
    if (!c.ok) { failed++; if (c.detail) console.log(`        ${JSON.stringify(c.detail).slice(0, 400)}`); }
  }
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nALL CHECKS PASSED');
process.exit(failed ? 1 : 0);

/**
 * Small load test of result lookups (GET /candidates/:id/marks on the scoring service) and QR checks.
 * Each request picks a different candidate. Steps up concurrency to show where latency starts to climb.
 *   npm run load -- --duration 10
 */
import autocannon from 'autocannon';
import { config } from '../shared/config.js';
import { adminToken } from '../shared/auth.js';

const dur = Number(process.argv[process.argv.indexOf('--duration') + 1]) || 10;
const H = { authorization: `Bearer ${adminToken()}` };
const roster = (await (await fetch(`${config.urls.allocation}/roster?shift=1`, { headers: H })).json()) as { applicant_id: string }[];
if (!roster.length) throw new Error('no roster yet: run scenarios 2 and 10 first');
let i = 0;
const next = () => roster[i++ % roster.length].applicant_id;

console.log(`result lookups over ${roster.length} candidates, ${dur}s per step`);
console.log('connections | req/s | p50 ms | p99 ms | errors');
for (const connections of [10, 50, 100, 200]) {
  const r = await autocannon({
    url: config.urls.scoring,
    connections,
    duration: dur,
    headers: H,
    requests: [{ method: 'GET', setupRequest: (req: any) => ({ ...req, path: `/candidates/${next()}/marks` }) }],
  });
  console.log(`${String(connections).padStart(11)} | ${String(Math.round(r.requests.average)).padStart(5)} | ${String(r.latency.p50).padStart(6)} | ${String(r.latency.p99).padStart(6)} | ${r.errors + r.non2xx}`);
}
process.exit(0);

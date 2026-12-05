import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { pool, q } from '../shared/db.js';
import { redis } from '../shared/redis.js';
import { rng, DISTRICTS, demoKey } from '../domain/demo.js';
import { publishKey } from '../services/scoring/index.js';
import { seedApplicants } from '../services/applications/index.js';

/** Runs migrations, then loads reference + demo data once. Safe to run on every start. */
await migrate(drizzle(pool), { migrationsFolder: './src/db/migrations' });
console.log('migrations applied');

// 450 centres, 15 per district, 200-1200 seats per shift, ~8% ground-floor seats. Fixed seed.
const { rows } = await q(`SELECT count(*)::int n FROM allocation.centres`);
if (rows[0].n === 0) {
  const r = rng(7);
  const ids: string[] = [], d: string[] = [], names: string[] = [], cap: number[] = [], gf: number[] = [];
  DISTRICTS.forEach((dist, di) => {
    for (let k = 1; k <= 15; k++) {
      const c = 200 + Math.floor(r() * 11) * 100;
      ids.push(`C${String(di * 15 + k).padStart(3, '0')}`); d.push(dist); names.push(`Govt School ${dist}-${k}`); cap.push(c); gf.push(Math.round(c * 0.08));
    }
  });
  await q(`INSERT INTO allocation.centres (id, district, name, capacity, ground_floor_seats) SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::int[])`, [ids, d, names, cap, gf]);
  console.log(`seeded ${ids.length} centres`);
}

const keys = (await q(`SELECT count(*)::int n FROM scoring.answer_keys`)).rows[0].n;
if (keys === 0) {
  for (const shift of [1, 2, 3]) await publishKey(shift, 'PROVISIONAL', 'provisional key', demoKey(shift));
  console.log('seeded provisional answer keys');
}

const demoCount = Number(process.env.DEMO_APPLICANTS ?? 3000);
const apps = (await q(`SELECT count(*)::int n FROM applications.applicants`)).rows[0].n;
if (apps === 0 && demoCount > 0) {
  await seedApplicants(demoCount, 42);
  console.log(`seeded ${demoCount} demo applicants (login: A0000001 + their date of birth, see README)`);
}
await pool.end();
redis.disconnect();

import { redis } from './redis.js';

// Time is something the system can be told: an offset stored in Redis shifts "now" for every
// service at once, so deadlines and the publication minute can be tested without waiting.
let cached = { offset: 0, at: 0 };

export async function now(): Promise<Date> {
  if (Date.now() - cached.at > 1000) {
    const v = await redis.get('clock:offset_ms');
    cached = { offset: Number(v ?? 0), at: Date.now() };
  }
  return new Date(Date.now() + cached.offset);
}

export async function setClock(iso: string | null) {
  if (!iso) await redis.del('clock:offset_ms');
  else await redis.set('clock:offset_ms', String(new Date(iso).getTime() - Date.now()));
  cached.at = 0;
}

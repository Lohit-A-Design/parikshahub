import { redis } from './redis.js';

// Fault switches shared by simulators and workers. Set them with POST /faults on the simulators
// service (or from the scenario runner). Stored in Redis so every process sees the same switches.
export type Faults = {
  gatewayCreateDelayMs?: number; // gateway answers order creation this late (our client times out at 2s)
  gatewayDuplicateCallbacks?: number; // send the success callback this many times
  gatewayLateCallbackMs?: number; // one extra callback arrives this late
  gatewayDropCallbacks?: boolean; // no callback at all, only the status query knows
  gatewayStatusLagMs?: number; // status query reports PENDING for this long after capture
  admitCardWorkerCrashAfter?: number; // an admit card worker exits after generating this many cards
  scoringWorkerCrashAfter?: number; // a scoring worker exits after scoring this many sheets
};

export async function getFaults(): Promise<Faults> {
  const v = await redis.get('faults');
  return v ? JSON.parse(v) : {};
}

export async function setFaults(f: Faults) {
  await redis.set('faults', JSON.stringify(f));
}

/** Count events toward a crash fault; returns true exactly when this process should die. */
export async function shouldCrash(name: 'admitCardWorkerCrashAfter' | 'scoringWorkerCrashAfter') {
  const f = await getFaults();
  const limit = f[name];
  if (!limit) return false;
  const n = await redis.incr(`faults:count:${name}`);
  if (n >= limit) {
    // clear the switch first so the restarted worker does not crash again
    delete f[name];
    await setFaults(f);
    await redis.del(`faults:count:${name}`);
    return true;
  }
  return false;
}

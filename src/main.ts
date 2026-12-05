import { startApplications } from './services/applications/index.js';
import { startAllocation } from './services/allocation/index.js';
import { startScoring } from './services/scoring/index.js';
import { startSimulators } from './simulators/index.js';
import { startAllocationWorker } from './workers/allocation-worker.js';
import { startAdmitCardWorker } from './workers/admit-card-worker.js';
import { startScoringWorker } from './workers/scoring-worker.js';
import { ensureBuckets } from './shared/storage.js';

// One image, many processes: ROLE picks what this container runs. Each role scales on its own.
const roles: Record<string, () => void> = {
  applications: startApplications,
  allocation: startAllocation,
  scoring: startScoring,
  simulators: startSimulators,
  'allocation-worker': startAllocationWorker,
  'admit-card-worker': startAdmitCardWorker,
  'scoring-worker': startScoringWorker,
};

const role = process.env.ROLE ?? '';
if (!roles[role]) {
  console.error(`ROLE must be one of: ${Object.keys(roles).join(', ')}`);
  process.exit(1);
}
await ensureBuckets();
roles[role]();

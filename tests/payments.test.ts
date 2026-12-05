import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { nextPaymentStatus, type PaymentStatus, type GatewayReport } from '../src/domain/payments.js';

describe('payment rule (invariant 1), random sequences of gateway reports', () => {
  it('captures at most once, and once captured never changes', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom<GatewayReport>('SUCCESS', 'FAILED', 'PENDING', 'NOT_FOUND'), { maxLength: 40 }), (reports) => {
        let s: PaymentStatus = 'INITIATED';
        let captures = 0;
        for (const r of reports) {
          const n = nextPaymentStatus(s, r);
          if (s === 'CAPTURED') expect(n).toBeNull();
          if (n === 'CAPTURED') captures++;
          if (n) s = n;
        }
        expect(captures).toBeLessThanOrEqual(1);
        expect(s === 'CAPTURED').toBe(reports.includes('SUCCESS'));
      }),
      { numRuns: 2000 },
    );
  });
});

export type PaymentStatus = 'INITIATED' | 'CAPTURED' | 'FAILED';
export type GatewayReport = 'SUCCESS' | 'FAILED' | 'PENDING' | 'NOT_FOUND';

/**
 * The single rule for moving a payment forward, used by BOTH the callback handler and the status
 * reconciler, so they can never disagree about what to do.
 *  - CAPTURED is final. Nothing ever moves it back, and a second success is a no-op.
 *  - SUCCESS always wins, even after FAILED: the gateway says money was taken, so we honour it.
 *  - FAILED only applies to a payment that is still INITIATED.
 *  - PENDING / NOT_FOUND change nothing; the reconciler asks again later.
 * Returns the new status, or null when there is nothing to do.
 */
export function nextPaymentStatus(current: PaymentStatus, report: GatewayReport): PaymentStatus | null {
  if (current === 'CAPTURED') return null;
  if (report === 'SUCCESS') return 'CAPTURED';
  if (report === 'FAILED' && current === 'INITIATED') return 'FAILED';
  return null;
}

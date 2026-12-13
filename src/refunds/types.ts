/**
 * Refund lifecycle (ADR-065).
 *
 *   pending               — merchant created a refund request, not yet authorized
 *   authorized            — merchant signed an authorization message off-chain
 *   submitted             — refund tx broadcast to the network
 *   pending_reconciliation — tx outcome uncertain (RPC timeout, ambiguous response)
 *   completed             — tx finalized and verified, funds moved
 *   failed                — definitive tx failure (on-chain error)
 *   cancelled             — merchant cancelled before authorizing
 *   expired               — pending/authorized too long without submission
 */
export const REFUND_STATUS = {
  PENDING: 'pending',
  AUTHORIZED: 'authorized',
  SUBMITTED: 'submitted',
  PENDING_RECONCILIATION: 'pending_reconciliation',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
} as const;

export type RefundStatus = (typeof REFUND_STATUS)[keyof typeof REFUND_STATUS];

export const REFUND_TRANSITIONS: Readonly<
  Record<RefundStatus, readonly RefundStatus[]>
> = {
  pending: ['authorized', 'cancelled', 'expired'],
  authorized: ['submitted', 'cancelled', 'expired'],
  submitted: ['completed', 'failed', 'pending_reconciliation'],
  pending_reconciliation: ['completed', 'failed'],
  completed: [],
  failed: [],
  cancelled: [],
  expired: [],
};

const TERMINAL: ReadonlySet<RefundStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
  'expired',
]);

export function isTerminalRefund(status: RefundStatus): boolean {
  return TERMINAL.has(status);
}

/**
 * Statuses that RESERVE refundable balance.
 *
 * Rationale: any refund that could still move funds out of the
 * merchant's wallet must be counted. `cancelled`, `failed`, and
 * `expired` do not reserve — those states mean no funds will ever leave
 * for that refund, so the balance is available again.
 */
export const RESERVING_STATUSES = [
  'pending',
  'authorized',
  'submitted',
  'pending_reconciliation',
  'completed',
] as const;

export interface RefundRecord {
  id: string;
  settlementId: string;
  merchantId: string;
  destinationWallet: string;
  amountRaw: string;
  status: RefundStatus;
  authorizedAt: Date | null;
  transactionId: string | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function toRefundRecord(
  row: typeof import('../db/schema.js').refunds.$inferSelect,
): RefundRecord {
  return {
    id: row.id,
    settlementId: row.settlementId,
    merchantId: row.merchantId,
    destinationWallet: row.destinationWallet,
    amountRaw: row.amountRaw,
    status: row.status as RefundStatus,
    authorizedAt: row.authorizedAt,
    transactionId: row.transactionId,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
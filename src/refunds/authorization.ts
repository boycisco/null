import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { invoices, merchants, refunds, settlements } from '../db/schema.js';
import {
  ConflictError,
  NotFoundError,
  UnauthorizedError,
} from '../errors.js';
import { verifyWalletSignature } from '../solana/signature.js';
import { toRefundRecord, type RefundRecord, type RefundStatus } from './types.js';

const AUTHORIZABLE: ReadonlySet<RefundStatus> = new Set([
  'pending',
  'authorized',
]);

/**
 * Build the exact bytes the merchant's wallet must sign to authorize a
 * refund. Deterministic — no timestamps, no random data. The refund ID
 * acts as a nonce (unique per refund).
 *
 * Changing this format invalidates all in-flight authorizations; only
 * change in coordination with the merchant dashboard.
 */
export function buildRefundAuthorizationMessage(args: {
  refundId: string;
  settlementId: string;
  destinationWallet: string;
  amountRaw: string;
}): string {
  return [
    'null refund authorization',
    '',
    `Refund ID: ${args.refundId}`,
    `Settlement ID: ${args.settlementId}`,
    `Destination: ${args.destinationWallet}`,
    `Amount (raw units): ${args.amountRaw}`,
    `Nonce: ${args.refundId}`,
    '',
    'Signing this message authorizes null to prepare a USDC refund transaction from your settlement wallet to the destination above. This signature does not itself move funds.',
  ].join('\n');
}

export interface AuthorizedRefund {
  refund: RefundRecord;
  /** True if the refund was already authorized before this call (idempotent replay). */
  alreadyAuthorized: boolean;
}

/**
 * Verify a merchant's off-chain signature and transition the refund to
 * `authorized`.
 *
 * Flow:
 *   1. Load refund + settlement + merchant (checking ownership)
 *   2. Reject if the refund is in a non-authorizable state (submitted,
 *      completed, cancelled, expired)
 *   3. If already `authorized`, verify signature and return idempotently
 *   4. Build the canonical authorization message
 *   5. Verify the Ed25519 signature against the merchant's settlement wallet
 *   6. Transition `pending → authorized` and set `authorized_at`
 *
 * The signature is verified against `settlements.merchant_wallet`, NOT
 * the merchant's `user_wallets.address`. The settlement wallet is where
 * the funds actually live, so it's the only wallet that can meaningfully
 * authorize a refund.
 */
export async function authorizeRefund(args: {
  userId: string;
  refundId: string;
  signatureBase58: string;
}): Promise<AuthorizedRefund> {
  // 1. Load + ownership check
  const [row] = await db
    .select({
      refund: refunds,
      settlement: settlements,
      merchantId: merchants.id,
    })
    .from(refunds)
    .innerJoin(settlements, eq(refunds.settlementId, settlements.id))
    .innerJoin(invoices, eq(settlements.invoiceId, invoices.id))
    .innerJoin(merchants, eq(invoices.merchantId, merchants.id))
    .where(
      and(
        eq(refunds.id, args.refundId),
        eq(merchants.userId, args.userId),
      ),
    )
    .limit(1);
  if (!row) throw new NotFoundError('refund not found');

  const { refund, settlement } = row;

  // 2. State check
  if (!AUTHORIZABLE.has(refund.status as RefundStatus)) {
    throw new ConflictError(
      `cannot authorize refund in status ${refund.status}`,
      'REFUND_NOT_AUTHORIZABLE',
    );
  }

  // 3. Build message
  const message = buildRefundAuthorizationMessage({
    refundId: refund.id,
    settlementId: refund.settlementId,
    destinationWallet: refund.destinationWallet,
    amountRaw: refund.amountRaw,
  });

  // 4. Verify signature
  const valid = verifyWalletSignature({
    address: settlement.merchantWallet,
    message,
    signatureBase58: args.signatureBase58,
  });
  if (!valid) {
    throw new UnauthorizedError(
      'invalid refund authorization signature',
      'INVALID_SIGNATURE',
    );
  }

  // 5. Idempotent replay: already authorized
  if (refund.status === 'authorized') {
    return {
      refund: toRefundRecord(refund),
      alreadyAuthorized: true,
    };
  }

  // 6. Transition pending → authorized
  const now = new Date();
  const [updated] = await db
    .update(refunds)
    .set({ status: 'authorized', authorizedAt: now, updatedAt: now })
    .where(
      and(
        eq(refunds.id, refund.id),
        eq(refunds.status, 'pending'),
      ),
    )
    .returning();
  if (!updated) {
    // Race: someone else transitioned between our read and update
    throw new ConflictError(
      'refund was modified concurrently',
      'REFUND_RACE',
    );
  }

  return {
    refund: toRefundRecord(updated),
    alreadyAuthorized: false,
  };
}

/**
 * Build the message for an existing refund without authorizing it. Used
 * by the merchant dashboard to show "sign this" UI before the user
 * actually signs. Same message format as `authorizeRefund` expects.
 */
export async function buildAuthorizationMessageForRefund(args: {
  userId: string;
  refundId: string;
}): Promise<{ message: string; merchantWallet: string; refund: RefundRecord }> {
  const [row] = await db
    .select({
      refund: refunds,
      settlement: settlements,
    })
    .from(refunds)
    .innerJoin(settlements, eq(refunds.settlementId, settlements.id))
    .innerJoin(invoices, eq(settlements.invoiceId, invoices.id))
    .innerJoin(merchants, eq(invoices.merchantId, merchants.id))
    .where(
      and(
        eq(refunds.id, args.refundId),
        eq(merchants.userId, args.userId),
      ),
    )
    .limit(1);
  if (!row) throw new NotFoundError('refund not found');

  const message = buildRefundAuthorizationMessage({
    refundId: row.refund.id,
    settlementId: row.refund.settlementId,
    destinationWallet: row.refund.destinationWallet,
    amountRaw: row.refund.amountRaw,
  });

  return {
    message,
    merchantWallet: row.settlement.merchantWallet,
    refund: toRefundRecord(row.refund),
  };
}
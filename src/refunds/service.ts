import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { invoices, merchants, refunds, settlements } from '../db/schema.js';
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../errors.js';
import { assertValidAddress } from '../solana/address.js';
import {
  RESERVING_STATUSES,
  toRefundRecord,
  type RefundRecord,
} from './types.js';

export interface RefundableBalance {
  settlementAmount: bigint;
  reserved: bigint;
  available: bigint;
}

export async function computeRefundableBalance(
  settlementId: string,
): Promise<RefundableBalance> {
  const [settlement] = await db
    .select()
    .from(settlements)
    .where(eq(settlements.id, settlementId))
    .limit(1);
  if (!settlement) throw new NotFoundError('settlement not found');
  if (settlement.status !== 'verified') {
    throw new ValidationError(
      `settlement not verified (status: ${settlement.status})`,
      'SETTLEMENT_NOT_VERIFIED',
    );
  }

  const priorRefunds = await db
    .select({ amountRaw: refunds.amountRaw })
    .from(refunds)
    .where(
      and(
        eq(refunds.settlementId, settlementId),
        inArray(refunds.status, [...RESERVING_STATUSES]),
      ),
    );

  let reserved = 0n;
  for (const r of priorRefunds) reserved += BigInt(r.amountRaw);

  const settlementAmount = BigInt(settlement.amountRaw);
  const available = settlementAmount > reserved ? settlementAmount - reserved : 0n;

  return { settlementAmount, reserved, available };
}

export async function createRefundRequest(args: {
  userId: string;
  settlementId: string;
  destinationWallet: string;
  amountRaw: bigint;
}): Promise<RefundRecord> {
  assertValidAddress(args.destinationWallet, 'refund destination');
  if (args.amountRaw <= 0n) {
    throw new ValidationError(
      `refund amount must be positive, got ${args.amountRaw}`,
      'INVALID_AMOUNT',
    );
  }

  return await db.transaction(async (tx) => {
    // 1. Lock the settlement row — THIS IS THE CONCURRENCY GUARD
    const [settlement] = await tx
      .select()
      .from(settlements)
      .where(eq(settlements.id, args.settlementId))
      .for('update');
    if (!settlement) throw new NotFoundError('settlement not found');
    if (settlement.status !== 'verified') {
      throw new ValidationError(
        `settlement not verified (status: ${settlement.status})`,
        'SETTLEMENT_NOT_VERIFIED',
      );
    }

    // AUD-009: reject self-refunds. A merchant refunding to their own
    // settlement wallet is a no-op on-chain but would burn a refund slot
    // and confuse the ledger.
    if (args.destinationWallet === settlement.merchantWallet) {
      throw new ValidationError(
        'refund destination must not equal the merchant settlement wallet',
        'REFUND_TO_SELF',
      );
    }

    // 2. Find the merchant through the invoice
    const [invoice] = await tx
      .select({ merchantId: invoices.merchantId })
      .from(invoices)
      .where(eq(invoices.id, settlement.invoiceId))
      .limit(1);
    if (!invoice) throw new NotFoundError('invoice not found');

    // 3. Verify ownership
    const [merchant] = await tx
      .select()
      .from(merchants)
      .where(
        and(
          eq(merchants.id, invoice.merchantId),
          eq(merchants.userId, args.userId),
        ),
      )
      .limit(1);
    if (!merchant) throw new NotFoundError('settlement not found');

    // 4. Compute current reserved (within the lock, so no races)
    const priorRefunds = await tx
      .select({ amountRaw: refunds.amountRaw })
      .from(refunds)
      .where(
        and(
          eq(refunds.settlementId, args.settlementId),
          inArray(refunds.status, [...RESERVING_STATUSES]),
        ),
      );

    let reserved = 0n;
    for (const r of priorRefunds) reserved += BigInt(r.amountRaw);

    const settlementAmount = BigInt(settlement.amountRaw);
    const available = settlementAmount > reserved ? settlementAmount - reserved : 0n;

    // 5. Reject if exceeds available
    if (args.amountRaw > available) {
      throw new ConflictError(
        `refund exceeds refundable balance (available ${available}, requested ${args.amountRaw})`,
        'INSUFFICIENT_REFUNDABLE_BALANCE',
      );
    }

    // 6. Insert
    const [row] = await tx
      .insert(refunds)
      .values({
        settlementId: args.settlementId,
        merchantId: invoice.merchantId,
        destinationWallet: args.destinationWallet,
        amountRaw: args.amountRaw.toString(),
        status: 'pending',
      })
      .returning();
    if (!row) throw new Error('failed to insert refund');

    return toRefundRecord(row);
  });
}

export async function getRefund(args: {
  userId: string;
  refundId: string;
}): Promise<RefundRecord> {
  const [row] = await db
    .select({ refund: refunds })
    .from(refunds)
    .innerJoin(merchants, eq(refunds.merchantId, merchants.id))
    .where(
      and(
        eq(refunds.id, args.refundId),
        eq(merchants.userId, args.userId),
      ),
    )
    .limit(1);
  if (!row) throw new NotFoundError('refund not found');
  return toRefundRecord(row.refund);
}

export async function listRefundsForSettlement(args: {
  userId: string;
  settlementId: string;
}): Promise<RefundRecord[]> {
  const [settlement] = await db
    .select()
    .from(settlements)
    .where(eq(settlements.id, args.settlementId))
    .limit(1);
  if (!settlement) throw new NotFoundError('settlement not found');

  const [invoice] = await db
    .select({ merchantId: invoices.merchantId })
    .from(invoices)
    .where(eq(invoices.id, settlement.invoiceId))
    .limit(1);
  if (!invoice) throw new NotFoundError('invoice not found');

  const [merchant] = await db
    .select()
    .from(merchants)
    .where(
      and(
        eq(merchants.id, invoice.merchantId),
        eq(merchants.userId, args.userId),
      ),
    )
    .limit(1);
  if (!merchant) throw new NotFoundError('settlement not found');

  const rows = await db
    .select()
    .from(refunds)
    .where(eq(refunds.settlementId, args.settlementId))
    .orderBy(refunds.createdAt);
  return rows.map(toRefundRecord);
}

/**
 * AUD-025: cancel a pending or authorized refund, atomically releasing the
 * reserved refundable balance.
 *
 * `REFUND_TRANSITIONS` permits `pending → cancelled` and
 * `authorized → cancelled`. Once the status becomes 'cancelled', the row
 * is no longer counted by `computeRefundableBalance` (which only sums rows
 * in `RESERVING_STATUSES`), so the merchant's available balance returns
 * immediately without waiting for the 7-day / 24-hour expiry TTL.
 *
 * Submitted/confirming/completed refunds are NOT cancellable — those
 * represent on-chain movements that must be reconciled, not cancelled.
 */
export async function cancelRefund(args: {
  userId: string;
  refundId: string;
}): Promise<RefundRecord> {
  return await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ refund: refunds })
      .from(refunds)
      .innerJoin(merchants, eq(refunds.merchantId, merchants.id))
      .where(
        and(
          eq(refunds.id, args.refundId),
          eq(merchants.userId, args.userId),
        ),
      )
      .for('update')
      .limit(1);
    if (!row) throw new NotFoundError('refund not found');

    const refund = toRefundRecord(row.refund);

    if (refund.status !== 'pending' && refund.status !== 'authorized') {
      throw new ConflictError(
        `refund status ${refund.status} cannot be cancelled`,
        'REFUND_NOT_CANCELLABLE',
      );
    }

    // CAS guard — concurrent cancel or transition loses cleanly.
    const [updated] = await tx
      .update(refunds)
      .set({ status: 'cancelled', updatedAt: new Date() })
      .where(
        and(
          eq(refunds.id, args.refundId),
          inArray(refunds.status, ['pending', 'authorized']),
        ),
      )
      .returning();
    if (!updated) {
      throw new ConflictError(
        'refund was modified concurrently',
        'REFUND_RACE',
      );
    }

    return toRefundRecord(updated);
  });
}
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { invoices, merchants, settlements } from '../db/schema.js';
import { NotFoundError } from '../errors.js';
import { emitInTx } from '../outbox/emitter.js';

export type InvoiceStatusAfterSettlement = 'partially_paid' | 'paid';

export interface SettlementRecord {
  id: string;
  invoiceId: string;
  paymentAttemptId: string;
  transactionId: string;
  amountRaw: bigint;
  outstandingBeforeRaw: bigint;
  surplusRaw: bigint;
  invoiceStatusAfter: InvoiceStatusAfterSettlement;
  verifiedAt: Date;
}

export function settlementToJson(s: SettlementRecord): Record<string, unknown> {
  return {
    id: s.id,
    invoiceId: s.invoiceId,
    paymentAttemptId: s.paymentAttemptId,
    transactionId: s.transactionId,
    amountRaw: s.amountRaw.toString(),
    outstandingBeforeRaw: s.outstandingBeforeRaw.toString(),
    surplusRaw: s.surplusRaw.toString(),
    invoiceStatusAfter: s.invoiceStatusAfter,
    verifiedAt: s.verifiedAt.toISOString(),
  };
}

export async function recordSettlement(args: {
  invoiceId: string;
  paymentAttemptId: string;
  transactionId: string;
  merchantWallet: string;
  network: string;
  settlementMint: string;
  actualAmountRaw: bigint;
}): Promise<SettlementRecord> {
  if (args.actualAmountRaw <= 0n) {
    throw new Error(
      `recordSettlement: amount must be positive, got ${args.actualAmountRaw}`,
    );
  }

  return await db.transaction(async (tx) => {
    const [invoice] = await tx
      .select()
      .from(invoices)
      .where(eq(invoices.id, args.invoiceId))
      .for('update');
    if (!invoice) throw new NotFoundError('invoice not found');

    const [existing] = await tx
      .select()
      .from(settlements)
      .where(eq(settlements.transactionId, args.transactionId))
      .limit(1);
    if (existing) {
      // Idempotent replay — no new emit, no new row
      return {
        id: existing.id,
        invoiceId: existing.invoiceId,
        paymentAttemptId: existing.paymentAttemptId,
        transactionId: existing.transactionId,
        amountRaw: BigInt(existing.amountRaw),
        outstandingBeforeRaw: BigInt(existing.outstandingBeforeRaw),
        surplusRaw: BigInt(existing.surplusRaw),
        invoiceStatusAfter:
          invoice.status === 'paid' ? 'paid' : 'partially_paid',
        verifiedAt: existing.verifiedAt,
      };
    }

    const prior = await tx
      .select({ amountRaw: settlements.amountRaw })
      .from(settlements)
      .where(eq(settlements.invoiceId, args.invoiceId));

    let paidSoFar = 0n;
    for (const p of prior) paidSoFar += BigInt(p.amountRaw);

    const target = BigInt(invoice.settlementTargetRaw);
    const outstandingBefore = target > paidSoFar ? target - paidSoFar : 0n;
    const surplus =
      args.actualAmountRaw > outstandingBefore
        ? args.actualAmountRaw - outstandingBefore
        : 0n;
    const outstandingAfter =
      args.actualAmountRaw >= outstandingBefore
        ? 0n
        : outstandingBefore - args.actualAmountRaw;

    const invoiceStatusAfter: InvoiceStatusAfterSettlement =
      outstandingAfter === 0n ? 'paid' : 'partially_paid';

    const [inserted] = await tx
      .insert(settlements)
      .values({
        invoiceId: args.invoiceId,
        paymentAttemptId: args.paymentAttemptId,
        transactionId: args.transactionId,
        merchantWallet: args.merchantWallet,
        network: args.network,
        settlementMint: args.settlementMint,
        amountRaw: args.actualAmountRaw.toString(),
        outstandingBeforeRaw: outstandingBefore.toString(),
        surplusRaw: surplus.toString(),
        status: 'verified',
        verifiedAt: new Date(),
      })
      .returning();
    if (!inserted) throw new Error('failed to insert settlement');

    await tx
      .update(invoices)
      .set({ status: invoiceStatusAfter, updatedAt: new Date() })
      .where(eq(invoices.id, args.invoiceId));

    // Phase 11b: emit SettlementRecorded atomically with the settlement insert
    await emitInTx(tx, {
      eventType: 'SettlementRecorded',
      aggregateType: 'invoice',
      aggregateId: args.invoiceId,
      payload: {
        settlementId: inserted.id,
        invoiceId: args.invoiceId,
        paymentAttemptId: args.paymentAttemptId,
        transactionId: args.transactionId,
        merchantWallet: args.merchantWallet,
        network: args.network,
        settlementMint: args.settlementMint,
        amountRaw: args.actualAmountRaw.toString(),
        outstandingBeforeRaw: outstandingBefore.toString(),
        surplusRaw: surplus.toString(),
        invoiceStatusAfter,
      },
    });

    return {
      id: inserted.id,
      invoiceId: inserted.invoiceId,
      paymentAttemptId: inserted.paymentAttemptId,
      transactionId: inserted.transactionId,
      amountRaw: BigInt(inserted.amountRaw),
      outstandingBeforeRaw: BigInt(inserted.outstandingBeforeRaw),
      surplusRaw: BigInt(inserted.surplusRaw),
      invoiceStatusAfter,
      verifiedAt: inserted.verifiedAt,
    };
  });
}

/**
 * AUD-015: list a merchant's settlements, filtered by ownership via the
 * invoices → merchants join. Returns the raw row shape so callers can
 * project additional fields (merchant wallet, network, status) without
 * coupling to SettlementRecord's checkout-oriented type.
 */
export async function listSettlementsForUser(args: {
  userId: string;
  merchantId?: string;
  limit?: number;
  offset?: number;
}): Promise<(typeof settlements.$inferSelect)[]> {
  const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
  const offset = Math.max(args.offset ?? 0, 0);

  const conditions = [eq(merchants.userId, args.userId)];
  if (args.merchantId) {
    conditions.push(eq(invoices.merchantId, args.merchantId));
  }

  const rows = await db
    .select({ settlement: settlements })
    .from(settlements)
    .innerJoin(invoices, eq(settlements.invoiceId, invoices.id))
    .innerJoin(merchants, eq(invoices.merchantId, merchants.id))
    .where(and(...conditions))
    .orderBy(desc(settlements.createdAt))
    .limit(limit)
    .offset(offset);

  return rows.map((r) => r.settlement);
}
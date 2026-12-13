import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { randomTokenBase58 } from '../crypto/random.js';
import {
  invoices,
  paymentAttempts,
  paymentReferences,
  quotes,
} from '../db/schema.js';
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../errors.js';
import { assertValidAddress } from '../solana/address.js';

export const ATTEMPT_STATUS = {
  PREPARING: 'preparing',
  AWAITING_SIGNATURE: 'awaiting_signature',
  SUBMITTED: 'submitted',
  CONFIRMING: 'confirming',
  PENDING_RECONCILIATION: 'pending_reconciliation',
  SUCCEEDED: 'succeeded',
  UNDERPAID: 'underpaid',
  FAILED: 'failed',
  EXPIRED: 'expired',
  CUSTOMER_REJECTED: 'customer_rejected',
  REJECTED: 'rejected',
} as const;

export const ACTIVE_ATTEMPT_STATUSES = [
  'preparing',
  'awaiting_signature',
  'submitted',
  'confirming',
  'pending_reconciliation',
] as const;

export const ATTEMPT_TIMEOUT_SECONDS = 30 * 60;

export type AttemptStatus = (typeof ATTEMPT_STATUS)[keyof typeof ATTEMPT_STATUS];

export interface PaymentAttemptRecord {
  id: string;
  invoiceId: string;
  quoteId: string;
  customerWallet: string;
  paymentTokenId: string;
  inputAmountRaw: string;
  minimumOutputRaw: string;
  status: AttemptStatus;
  preparedMessageHash: string | null;
  preparedAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

function toRecord(
  row: typeof paymentAttempts.$inferSelect,
): PaymentAttemptRecord {
  return {
    id: row.id,
    invoiceId: row.invoiceId,
    quoteId: row.quoteId,
    customerWallet: row.customerWallet,
    paymentTokenId: row.paymentTokenId,
    inputAmountRaw: row.inputAmountRaw,
    minimumOutputRaw: row.minimumOutputRaw,
    status: row.status as AttemptStatus,
    preparedMessageHash: row.preparedMessageHash,
    preparedAt: row.preparedAt,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function attemptToJson(a: PaymentAttemptRecord): Record<string, unknown> {
  return {
    id: a.id,
    invoiceId: a.invoiceId,
    quoteId: a.quoteId,
    customerWallet: a.customerWallet,
    paymentTokenId: a.paymentTokenId,
    inputAmountRaw: a.inputAmountRaw,
    minimumOutputRaw: a.minimumOutputRaw,
    status: a.status,
    // AUD-026: align with the shape returned by /pay/.../attempt/:id —
    // callers rely on expiresAt for the checkout countdown.
    expiresAt: a.expiresAt.toISOString(),
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

/**
 * Create a payment attempt from a quote.
 *
 * AUD-006: this function is now a serialized transaction that enforces:
 *   1. Quote exists, is active, not expired (pre-existing)
 *   2. Invoice is open/partially_paid AND not expired (new)
 *   3. Quote is atomically marked 'consumed' (new — prevents reuse)
 *   4. No other active attempt exists on this invoice (pre-existing + DB
 *      partial unique index as backstop)
 *
 * The `SELECT ... FOR UPDATE` on the invoice serializes concurrent attempt
 * creations for the same invoice, preventing races with settlement.
 * Without this, a pre-generated Quote B could be turned into Attempt B
 * *after* Attempt A pays the invoice — double-charging the customer.
 */
export async function createPaymentAttempt(args: {
  quoteId: string;
  customerWallet: string;
}): Promise<PaymentAttemptRecord> {
  assertValidAddress(args.customerWallet, 'customer wallet');

  return await db.transaction(async (tx) => {
    // Step 1: locate the quote (no lock — just to know which invoice to lock).
    const [quoteBefore] = await tx
      .select()
      .from(quotes)
      .where(eq(quotes.id, args.quoteId))
      .limit(1);
    if (!quoteBefore) throw new NotFoundError('quote not found');

    // Step 2: lock the invoice row. Every attempt creation for this invoice
    // serializes here, guaranteeing we see the latest status/expiry.
    const [invoice] = await tx
      .select()
      .from(invoices)
      .where(eq(invoices.id, quoteBefore.invoiceId))
      .for('update')
      .limit(1);
    if (!invoice) throw new NotFoundError('invoice not found');

    // Step 3: re-read the quote inside the lock so we see any concurrent
    // consumption attempt that committed just before we acquired the lock.
    const [quote] = await tx
      .select()
      .from(quotes)
      .where(eq(quotes.id, args.quoteId))
      .limit(1);
    if (!quote) throw new NotFoundError('quote not found');

    // Step 4: quote checks — specific error code for 'consumed' preserves
    // the pre-AUD-006 contract tested by `quotes.test.ts`.
    if (quote.status === 'consumed') {
      throw new ConflictError(
        'this quote has already been used to create a payment attempt',
        'QUOTE_ALREADY_CONSUMED',
      );
    }
    if (quote.status !== 'active') {
      throw new ValidationError(
        `quote status ${quote.status} does not allow a new attempt`,
        'QUOTE_NOT_ACTIVE',
      );
    }
    if (quote.expiresAt.getTime() <= Date.now()) {
      throw new ValidationError('quote has expired', 'QUOTE_EXPIRED');
    }

    // Step 5: AUD-006 — invoice must be payable and not expired.
    if (invoice.status !== 'open' && invoice.status !== 'partially_paid') {
      throw new ConflictError(
        `invoice status ${invoice.status} does not allow new payment attempts`,
        'INVOICE_NOT_PAYABLE',
      );
    }
    if (invoice.expiresAt.getTime() <= Date.now()) {
      throw new ValidationError('invoice has expired', 'INVOICE_EXPIRED');
    }

    // Step 6: no other active attempt on this invoice. The partial unique
    // index is the authoritative guard, but this explicit check gives a
    // clean error before we consume the quote.
    const [existingActive] = await tx
      .select({ id: paymentAttempts.id })
      .from(paymentAttempts)
      .where(
        and(
          eq(paymentAttempts.invoiceId, invoice.id),
          inArray(paymentAttempts.status, [...ACTIVE_ATTEMPT_STATUSES]),
        ),
      )
      .limit(1);
    if (existingActive) {
      throw new ConflictError(
        'another payment attempt is already active for this invoice',
        'ACTIVE_ATTEMPT_EXISTS',
      );
    }

    // Step 7: AUD-006 — consume the quote atomically. If a concurrent call
    // won the race, this updates zero rows and we reject.
    const consumed = await tx
      .update(quotes)
      .set({ status: 'consumed' })
      .where(and(eq(quotes.id, quote.id), eq(quotes.status, 'active')))
      .returning({ id: quotes.id });
    if (consumed.length === 0) {
      throw new ConflictError(
        'this quote has already been used to create a payment attempt',
        'QUOTE_ALREADY_CONSUMED',
      );
    }

    // Step 8: insert the attempt.
    const [row] = await tx
      .insert(paymentAttempts)
      .values({
        invoiceId: quote.invoiceId,
        quoteId: quote.id,
        customerWallet: args.customerWallet,
        paymentTokenId: quote.paymentTokenId,
        inputAmountRaw: quote.inputAmountRaw,
        minimumOutputRaw: quote.minimumOutputRaw,
        status: ATTEMPT_STATUS.PREPARING,
        expiresAt: new Date(Date.now() + ATTEMPT_TIMEOUT_SECONDS * 1000),
      })
      .returning();
    if (!row) throw new Error('failed to create payment attempt');

    // AUD-011: generate a payment reference and persist it. The reference is
    // a random 32-byte pubkey that becomes a read-only account in the
    // payment transaction — that lets external systems correlate deposits
    // to this attempt via getSignaturesForAddress(reference). Insert happens
    // in the same transaction as the attempt for atomicity.
    const referenceAddress = randomTokenBase58(32);
    await tx.insert(paymentReferences).values({
      paymentAttemptId: row.id,
      network: invoice.settlementNetwork,
      referenceAddress,
      referenceType: 'solana-pay',
    });

    return toRecord(row);
  });
}

export async function getPaymentAttempt(
  id: string,
): Promise<PaymentAttemptRecord> {
  const [row] = await db
    .select()
    .from(paymentAttempts)
    .where(eq(paymentAttempts.id, id))
    .limit(1);
  if (!row) throw new NotFoundError('payment attempt not found');
  return toRecord(row);
}

/**
 * AUD-011: look up the payment reference for an attempt. Returns null for
 * legacy attempts created before reference support shipped — callers use
 * that signal to skip reference verification on historical data.
 */
export async function getAttemptReference(
  attemptId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ referenceAddress: paymentReferences.referenceAddress })
    .from(paymentReferences)
    .where(eq(paymentReferences.paymentAttemptId, attemptId))
    .limit(1);
  return row?.referenceAddress ?? null;
}
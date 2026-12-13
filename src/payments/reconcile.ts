import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  blockchainTransactions,
  invoices,
  paymentAttempts,
  paymentTokens,
} from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import type { SolanaRpc } from '../solana/rpc.js';
import { deriveAta } from '../solana/usdc-account.js';
import { verifyPayment, verifySwapPayment } from '../solana/verify.js';
import { getAttemptReference, type AttemptStatus } from './attempts.js';
import { markConfirming, markPendingReconciliation, transition } from './state-machine.js';
import { recordSettlement, type SettlementRecord } from './settlement.js';

export interface ReconcileResult {
  status: AttemptStatus;
  changed: boolean;
  reason?: string;
  settlement?: SettlementRecord;
}

const UNFINALIZED_TIMEOUT_MS = 60_000;

export async function reconcileAttempt(args: {
  attemptId: string;
  rpc: SolanaRpc;
}): Promise<ReconcileResult> {
  const [attempt] = await db
    .select()
    .from(paymentAttempts)
    .where(eq(paymentAttempts.id, args.attemptId))
    .limit(1);
  if (!attempt) throw new NotFoundError('payment attempt not found');

  const currentStatus = attempt.status as AttemptStatus;

  if (['succeeded', 'underpaid', 'failed', 'expired', 'rejected', 'customer_rejected'].includes(currentStatus)) {
    return { status: currentStatus, changed: false };
  }

  const [txRow] = await db
    .select()
    .from(blockchainTransactions)
    .where(eq(blockchainTransactions.paymentAttemptId, args.attemptId))
    .limit(1);
  if (!txRow) throw new NotFoundError('no blockchain transaction for attempt');

  let parsedTx;
  try {
    parsedTx = await args.rpc.getTransaction({ signature: txRow.signature, commitment: 'finalized' });
  } catch {
    const submittedAt = txRow.submittedAt ?? txRow.createdAt;
    const ageMs = Date.now() - submittedAt.getTime();
    if (ageMs >= UNFINALIZED_TIMEOUT_MS && (currentStatus === 'submitted' || currentStatus === 'confirming')) {
      if (currentStatus === 'submitted') {
        try { await markConfirming(args.attemptId); } catch { /* raced */ }
      }
      await markPendingReconciliation(args.attemptId);
      return { status: 'pending_reconciliation', changed: true, reason: 'RPC_ERROR_TIMEOUT' };
    }
    return { status: currentStatus, changed: false, reason: 'RPC_ERROR' };
  }

  if (!parsedTx) {
    const submittedAt = txRow.submittedAt ?? txRow.createdAt;
    const ageMs = Date.now() - submittedAt.getTime();
    if (ageMs < UNFINALIZED_TIMEOUT_MS) {
      return { status: currentStatus, changed: false, reason: 'NOT_YET_FINALIZED' };
    }
    if (currentStatus === 'submitted' || currentStatus === 'confirming') {
      if (currentStatus === 'submitted') {
        try { await markConfirming(args.attemptId); } catch { /* raced */ }
      }
      await markPendingReconciliation(args.attemptId);
      return { status: 'pending_reconciliation', changed: true, reason: 'UNFINALIZED_TIMEOUT' };
    }
    return { status: currentStatus, changed: false };
  }

  const [invoiceRow] = await db.select().from(invoices).where(eq(invoices.id, attempt.invoiceId)).limit(1);
  if (!invoiceRow) throw new NotFoundError('invoice not found');
  if (!invoiceRow.merchantSettlementWallet) {
    throw new ConflictError(
      'invoice is missing its settlement wallet snapshot; cannot reconcile',
      'INVOICE_MISSING_SETTLEMENT_WALLET',
    );
  }

  const [tokenRow] = await db
    .select({ mintAddress: paymentTokens.mintAddress })
    .from(paymentTokens)
    .where(eq(paymentTokens.id, attempt.paymentTokenId))
    .limit(1);
  if (!tokenRow) throw new NotFoundError('payment token not found');

  const expectedAta = await deriveAta({ mint: invoiceRow.settlementMint, owner: invoiceRow.merchantSettlementWallet });

  await db
    .update(blockchainTransactions)
    .set({
      status: parsedTx.err === null ? 'finalized' : 'failed',
      confirmedAt: txRow.confirmedAt ?? new Date(),
      finalizedAt: new Date(),
      failureReason: parsedTx.err === null ? null : 'on-chain error',
      updatedAt: new Date(),
    })
    .where(eq(blockchainTransactions.id, txRow.id));

  // Route to the appropriate verifier
  const isSwap = tokenRow.mintAddress !== invoiceRow.settlementMint;
  
  // AUD-011: fetch the attempt's payment reference. New attempts always
  // have one; legacy attempts return null and the verifier skips the
  // reference check (backward compatible).
  const expectedReference = await getAttemptReference(args.attemptId);
  const referenceArg = expectedReference ? { expectedReference } : {};

  const result = isSwap
    ? verifySwapPayment({
        tx: parsedTx,
        expectedMint: invoiceRow.settlementMint,
        expectedMerchantWallet: invoiceRow.merchantSettlementWallet,
        expectedMerchantAta: expectedAta,
        minimumOutputRaw: BigInt(attempt.minimumOutputRaw),
        ...referenceArg,
      })
    : verifyPayment({
        tx: parsedTx,
        expectedMint: invoiceRow.settlementMint,
        expectedMerchantWallet: invoiceRow.merchantSettlementWallet,
        expectedMerchantAta: expectedAta,
        minimumOutputRaw: BigInt(attempt.minimumOutputRaw),
        ...referenceArg,
      });

  const advanceToTerminal = async (target: 'succeeded' | 'underpaid' | 'failed') => {
    if (currentStatus === 'submitted') {
      try { await markConfirming(args.attemptId); } catch { /* raced */ }
    }
    await transition({ attemptId: args.attemptId, to: target });
  };

  if (result.ok) {
    const settlement = await recordSettlement({
      invoiceId: invoiceRow.id,
      paymentAttemptId: attempt.id,
      transactionId: txRow.id,
      merchantWallet: invoiceRow.merchantSettlementWallet,
      network: invoiceRow.settlementNetwork,
      settlementMint: invoiceRow.settlementMint,
      actualAmountRaw: result.actualAmountRaw,
    });

    const target: 'succeeded' | 'underpaid' = settlement.invoiceStatusAfter === 'paid' ? 'succeeded' : 'underpaid';
    await advanceToTerminal(target);
    return { status: target, changed: true, settlement };
  }

  if (result.reason === 'INSUFFICIENT_AMOUNT' && result.actualAmountRaw !== undefined && result.actualAmountRaw > 0n) {
    const settlement = await recordSettlement({
      invoiceId: invoiceRow.id,
      paymentAttemptId: attempt.id,
      transactionId: txRow.id,
      merchantWallet: invoiceRow.merchantSettlementWallet,
      network: invoiceRow.settlementNetwork,
      settlementMint: invoiceRow.settlementMint,
      actualAmountRaw: result.actualAmountRaw,
    });
    await advanceToTerminal('underpaid');
    return { status: 'underpaid', changed: true, settlement };
  }

  if (result.reason === 'FAILED_TX') {
    await advanceToTerminal('failed');
    return { status: 'failed', changed: true, reason: 'FAILED_TX' };
  }

  if (currentStatus === 'submitted') {
    try { await markConfirming(args.attemptId); } catch { /* raced */ }
  }
  await markPendingReconciliation(args.attemptId);
  return { status: 'pending_reconciliation', changed: true, reason: result.reason };
}
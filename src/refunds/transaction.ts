import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  blockchainTransactions,
  invoices,
  refunds,
  settlements,
} from '../db/schema.js';
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from '../errors.js';
import type { SolanaRpc } from '../solana/rpc.js';
import {
  decodeSignedTransaction,
  sha256Hex,
  verifySignedTransaction,
} from '../solana/signed-tx.js';
import { verifyRefundTransaction } from '../solana/verify-refund.js';
import { emitInTx } from '../outbox/emitter.js';
import { deriveAta } from '../solana/usdc-account.js';
import type { RefundStatus } from './types.js';
import { logger } from '../logger.js';

const UNFINALIZED_TIMEOUT_MS = 60_000;

// =============================================================================
// submitRefundTransaction
// =============================================================================

export interface RefundSubmitResult {
  signature: string;
  broadcast: boolean;
  replayed: boolean;
}

/**
 * Accept a merchant-signed refund transaction.
 *
 * Flow (mirrors `submitSignedTransaction` for payments):
 *   1. Local verification: fee payer === merchant wallet, Ed25519 valid
 *   2. Idempotency: same signature already recorded?
 *   3. Refund must be `authorized` (else 409)
 *   4. `enableLiveSubmission` must be true (else 503)
 *   5. In one transaction: insert blockchain_transactions row
 *      (type=refund), CAS `authorized → submitted`, set transaction_id
 *   6. Broadcast via rpc.sendRawTransaction
 *
 * If broadcast fails, we still return 202 with `broadcast: false`.
 * Reconciliation resolves the truth via on-chain lookup.
 */
export async function submitRefundTransaction(args: {
  userId: string;
  refundId: string;
  signedTransactionBase64: string;
  rpc: SolanaRpc;
  enableLiveSubmission: boolean;
}): Promise<RefundSubmitResult> {
  // 1. Load refund + settlement + merchant ownership
  const [row] = await db
    .select({
      refund: refunds,
      settlement: settlements,
    })
    .from(refunds)
    .innerJoin(settlements, eq(refunds.settlementId, settlements.id))
    .innerJoin(invoices, eq(settlements.invoiceId, invoices.id))
    .innerJoin(
      (await import('../db/schema.js')).merchants,
      eq(invoices.merchantId, (await import('../db/schema.js')).merchants.id),
    )
    .where(
      and(
        eq(refunds.id, args.refundId),
        eq(
          (await import('../db/schema.js')).merchants.userId,
          args.userId,
        ),
      ),
    )
    .limit(1);
  if (!row) throw new NotFoundError('refund not found');

  const refund = row.refund;
  const settlement = row.settlement;

  // AUD-001: extract signature first (cheap decode, no crypto) — needed by
  // the idempotency check that must come before state/status guards so
  // legitimate retries return "replayed" rather than a stale-state error.
  let decodedEarly;
  try {
    decodedEarly = decodeSignedTransaction(args.signedTransactionBase64);
  } catch (err) {
    throw new ValidationError(
      err instanceof Error ? err.message : 'invalid transaction',
      'INVALID_SIGNATURE',
    );
  }
  const signature = decodedEarly.signature;

  // Idempotency: same signature for same refund → replay; different → conflict.
  const [existing] = await db
    .select()
    .from(blockchainTransactions)
    .where(
      and(
        eq(blockchainTransactions.network, settlement.network),
        eq(blockchainTransactions.signature, signature),
      ),
    )
    .limit(1);

  if (existing) {
    if (refund.transactionId === existing.id) {
      return { signature, broadcast: true, replayed: true };
    }
    throw new ConflictError(
      'signature already used by a different transaction',
      'SIG_ALREADY_USED',
    );
  }

  // Cheap state guards — fail fast before crypto work.
  if (!args.enableLiveSubmission) {
    throw new ServiceUnavailableError(
      'live transaction submission is disabled on this environment',
      'LIVE_SUBMISSION_DISABLED',
    );
  }
  if (refund.status !== 'authorized') {
    throw new ConflictError(
      `refund is in status ${refund.status}, expected authorized`,
      'REFUND_NOT_AUTHORIZED',
    );
  }

  // Cryptographic verification: fee payer + Ed25519. Hash binding is checked
  // separately below to keep the error taxonomy precise.
  let decoded;
  try {
    decoded = verifySignedTransaction({
      signedTransactionBase64: args.signedTransactionBase64,
      expectedFeePayer: settlement.merchantWallet,
    });
  } catch (err) {
    throw new ValidationError(
      err instanceof Error ? err.message : 'invalid signature',
      'INVALID_SIGNATURE',
    );
  }

  // AUD-001: bind the submitted message to what /prepare committed to.
  if (refund.preparedMessageHash === null) {
    throw new ConflictError(
      'refund has not been prepared; call /refunds/:id/prepare before submit',
      'REFUND_NOT_PREPARED',
    );
  }
  const actualHash = sha256Hex(decoded.messageBytes);
  if (actualHash !== refund.preparedMessageHash) {
    throw new ValidationError(
      'submitted message does not match prepared message',
      'MESSAGE_HASH_MISMATCH',
    );
  }

  // 6. Atomic insert + CAS
  const txRow = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(blockchainTransactions)
      .values({
        paymentAttemptId: null,
        network: settlement.network,
        signature,
        transactionType: 'refund',
        status: 'submitted',
        submittedAt: new Date(),
      })
      .returning();
    if (!inserted) throw new Error('failed to insert blockchain_transaction');

    const [updated] = await tx
      .update(refunds)
      .set({
        status: 'submitted',
        transactionId: inserted.id,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(refunds.id, refund.id),
          eq(refunds.status, 'authorized'),
        ),
      )
      .returning();
    if (!updated) {
      throw new ConflictError(
        'refund is no longer authorized',
        'REFUND_NOT_AUTHORIZED',
      );
    }

    return inserted;
  });

  void txRow;

  // 7. Broadcast
  let broadcast = false;
  try {
    await args.rpc.sendRawTransaction({
      signedTransactionBase64: args.signedTransactionBase64,
      commitment: 'confirmed',
    });
    broadcast = true;
  } catch (err) {
    // AUD-020 (enhanced 2026-12-11): full diagnostic chain preserved.
    logger.warn(
      {
        refundId: args.refundId,
        signature,
        err: err instanceof Error ? err.message : String(err),
        diagnostics: extractRpcErrorDiagnostics(err),
      },
      'submitRefundTransaction: rpc.sendRawTransaction failed; deferring to reconciliation',
    );
  }

  return { signature, broadcast, replayed: false };
}

function extractRpcErrorDiagnostics(err: unknown): Record<string, unknown> {
  const diag: Record<string, unknown> = {};
  let current: unknown = err;
  let depth = 0;
  while (current && depth < 6) {
    if (typeof current === 'object' && current !== null) {
      const o = current as Record<string, unknown>;
      if (Array.isArray(o['logs'])) diag['logs'] = o['logs'];
      if (typeof o['name'] === 'string') diag[`depth${depth}Name`] = o['name'];
      if (typeof o['code'] === 'number') diag[`depth${depth}Code`] = o['code'];
      if (depth > 0 && typeof o['message'] === 'string') {
        diag[`depth${depth}Message`] = o['message'];
      }
      if (o['context'] && typeof o['context'] === 'object') {
        const ctx = o['context'] as Record<string, unknown>;
        if (Array.isArray(ctx['logs'])) diag['contextLogs'] = ctx['logs'];
        if (ctx['err'] !== undefined) diag['contextErr'] = ctx['err'];
      }
      if (o['cause'] !== undefined) {
        current = o['cause'];
        depth++;
        continue;
      }
    }
    break;
  }
  return diag;
}

// =============================================================================
// reconcileRefund
// =============================================================================

export interface RefundReconcileResult {
  status: RefundStatus;
  changed: boolean;
  reason?: string;
}

/**
 * Reconcile a refund against its finalized on-chain transaction.
 *
 * Mirrors `reconcileAttempt` (ADR-057) but with refund-specific
 * verification: source owner must be the merchant settlement wallet.
 */
export async function reconcileRefund(args: {
  refundId: string;
  rpc: SolanaRpc;
}): Promise<RefundReconcileResult> {
  const [refund] = await db
    .select()
    .from(refunds)
    .where(eq(refunds.id, args.refundId))
    .limit(1);
  if (!refund) throw new NotFoundError('refund not found');

  const currentStatus = refund.status as RefundStatus;

  if (
    currentStatus === 'completed' ||
    currentStatus === 'failed' ||
    currentStatus === 'cancelled' ||
    currentStatus === 'expired'
  ) {
    return { status: currentStatus, changed: false };
  }

  if (!refund.transactionId) {
    return { status: currentStatus, changed: false, reason: 'NO_TRANSACTION' };
  }

  const [txRow] = await db
    .select()
    .from(blockchainTransactions)
    .where(eq(blockchainTransactions.id, refund.transactionId))
    .limit(1);
  if (!txRow) throw new NotFoundError('blockchain_transaction not found');

  let parsedTx;
  try {
    parsedTx = await args.rpc.getTransaction({
      signature: txRow.signature,
      commitment: 'finalized',
    });
  } catch {
    const ageMs = Date.now() - (txRow.submittedAt ?? txRow.createdAt).getTime();
    if (
      ageMs >= UNFINALIZED_TIMEOUT_MS &&
      (currentStatus === 'submitted' || currentStatus === 'pending_reconciliation')
    ) {
      return { status: currentStatus, changed: false, reason: 'RPC_ERROR_TIMEOUT' };
    }
    return { status: currentStatus, changed: false, reason: 'RPC_ERROR' };
  }

  if (!parsedTx) {
    const ageMs = Date.now() - (txRow.submittedAt ?? txRow.createdAt).getTime();
    if (ageMs < UNFINALIZED_TIMEOUT_MS) {
      return { status: currentStatus, changed: false, reason: 'NOT_YET_FINALIZED' };
    }
    if (currentStatus === 'submitted') {
      await db
        .update(refunds)
        .set({ status: 'pending_reconciliation', updatedAt: new Date() })
        .where(eq(refunds.id, refund.id));
      return { status: 'pending_reconciliation', changed: true, reason: 'UNFINALIZED_TIMEOUT' };
    }
    return { status: currentStatus, changed: false };
  }

  // Update tx row with finality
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

  // Load settlement for mint info
  const [settlement] = await db
    .select()
    .from(settlements)
    .where(eq(settlements.id, refund.settlementId))
    .limit(1);
  if (!settlement) throw new NotFoundError('settlement not found');

  // AUD-009: derive expected ATAs so verification can fall back when
  // the RPC response omits postTokenBalances.owner.
  const expectedSourceAta = await deriveAta({
    mint: settlement.settlementMint,
    owner: settlement.merchantWallet,
  });
  const expectedDestinationAta = await deriveAta({
    mint: settlement.settlementMint,
    owner: refund.destinationWallet,
  });

  // Verify
  const result = verifyRefundTransaction({
    tx: parsedTx,
    expectedMint: settlement.settlementMint,
    expectedSourceWallet: settlement.merchantWallet,
    expectedDestinationWallet: refund.destinationWallet,
    minimumAmountRaw: BigInt(refund.amountRaw),
    expectedSourceAta,
    expectedDestinationAta,
  });

  if (result.ok) {
    // AUD-008: CAS guard prevents duplicate RefundCompleted events when
    // two reconcilers race. Only the winner's status transition succeeds;
    // the loser sees no rows and returns changed: false.
    const emitted = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(refunds)
        .set({
          status: 'completed',
          completedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(refunds.id, refund.id),
            inArray(refunds.status, ['submitted', 'pending_reconciliation']),
          ),
        )
        .returning({ id: refunds.id });

      if (!updated) return false;

      await emitInTx(tx, {
        eventType: 'RefundCompleted',
        aggregateType: 'refund',
        aggregateId: refund.id,
        payload: {
          refundId: refund.id,
          settlementId: refund.settlementId,
          amountRaw: refund.amountRaw,
          destinationWallet: refund.destinationWallet,
          transactionId: refund.transactionId,
        },
      });
      return true;
    });

    if (!emitted) {
      const [refreshed] = await db
        .select()
        .from(refunds)
        .where(eq(refunds.id, refund.id))
        .limit(1);
      return {
        status: (refreshed?.status as RefundStatus) ?? 'completed',
        changed: false,
      };
    }
    return { status: 'completed', changed: true };
  }

  if (result.reason === 'FAILED_TX') {
    const [updated] = await db
      .update(refunds)
      .set({ status: 'failed', updatedAt: new Date() })
      .where(
        and(
          eq(refunds.id, refund.id),
          inArray(refunds.status, ['submitted', 'pending_reconciliation']),
        ),
      )
      .returning({ id: refunds.id });
    if (updated) {
      return { status: 'failed', changed: true, reason: 'FAILED_TX' };
    }
    const [refreshed] = await db
      .select()
      .from(refunds)
      .where(eq(refunds.id, refund.id))
      .limit(1);
    return {
      status: (refreshed?.status as RefundStatus) ?? 'failed',
      changed: false,
      reason: 'FAILED_TX_RACED',
    };
  }

  // Other reasons: uncertain
  if (currentStatus === 'submitted') {
    await db
      .update(refunds)
      .set({ status: 'pending_reconciliation', updatedAt: new Date() })
      .where(eq(refunds.id, refund.id));
    return { status: 'pending_reconciliation', changed: true, reason: result.reason };
  }
  return { status: currentStatus, changed: false, reason: result.reason };
}
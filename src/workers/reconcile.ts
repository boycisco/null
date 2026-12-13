import { and, asc, eq, inArray, isNotNull, lte } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  blockchainTransactions,
  paymentAttempts,
  refunds,
} from '../db/schema.js';
import { logger } from '../logger.js';
import { reconcileAttempt } from '../payments/reconcile.js';
import { reconcileRefund } from '../refunds/transaction.js';
import type { SolanaRpc } from '../solana/rpc.js';

const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_STALE_AFTER_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 30_000;

export interface ReconcileIterationResult {
  attemptsTried: number;
  attemptsChanged: number;
  refundsTried: number;
  refundsChanged: number;
  errors: number;
}

export async function reconcileStaleOnce(args: {
  rpc: SolanaRpc;
  batchSize?: number;
  staleAfterMs?: number;
}): Promise<ReconcileIterationResult> {
  const batchSize = args.batchSize ?? DEFAULT_BATCH_SIZE;
  const staleAfterMs = args.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const staleBefore = new Date(Date.now() - staleAfterMs);

  let attemptsTried = 0;
  let attemptsChanged = 0;
  let refundsTried = 0;
  let refundsChanged = 0;
  let errors = 0;

  // ===== Payment attempts =====
  // JOIN blockchain_transactions because payment_attempts has no
  // submitted_at column (it lives on the tx row).
  const staleAttempts = await db
    .select({ id: paymentAttempts.id })
    .from(paymentAttempts)
    .innerJoin(
      blockchainTransactions,
      eq(blockchainTransactions.paymentAttemptId, paymentAttempts.id),
    )
    .where(
      and(
        inArray(paymentAttempts.status, [
          'submitted',
          'confirming',
          'pending_reconciliation',
        ]),
        isNotNull(blockchainTransactions.submittedAt),
        lte(blockchainTransactions.submittedAt, staleBefore),
      ),
    )
    .orderBy(
      asc(blockchainTransactions.submittedAt),
      asc(paymentAttempts.id),
    )
    .limit(batchSize);

  for (const { id } of staleAttempts) {
    attemptsTried++;
    try {
      const result = await reconcileAttempt({ attemptId: id, rpc: args.rpc });
      if (result.changed) attemptsChanged++;
    } catch (err) {
      errors++;
      logger.error(
        {
          attemptId: id,
          err: err instanceof Error ? err.message : String(err),
        },
        'reconcile worker: attempt reconcile failed',
      );
    }
  }

  // ===== Refunds =====
  // refunds.updated_at changes when status becomes 'submitted', so it's
  // a valid staleness proxy for the refund flow.
  const staleRefunds = await db
    .select({ id: refunds.id })
    .from(refunds)
    .where(
      and(
        inArray(refunds.status, ['submitted', 'pending_reconciliation']),
        isNotNull(refunds.transactionId),
        lte(refunds.updatedAt, staleBefore),
      ),
    )
    .orderBy(asc(refunds.updatedAt), asc(refunds.id))
    .limit(batchSize);

  for (const { id } of staleRefunds) {
    refundsTried++;
    try {
      const result = await reconcileRefund({ refundId: id, rpc: args.rpc });
      if (result.changed) refundsChanged++;
    } catch (err) {
      errors++;
      logger.error(
        {
          refundId: id,
          err: err instanceof Error ? err.message : String(err),
        },
        'reconcile worker: refund reconcile failed',
      );
    }
  }

  return {
    attemptsTried,
    attemptsChanged,
    refundsTried,
    refundsChanged,
    errors,
  };
}

export async function runReconcileWorker(args: {
  rpc: SolanaRpc;
  pollIntervalMs?: number;
  batchSize?: number;
  staleAfterMs?: number;
  maxIterations?: number;
  signal?: AbortSignal;
  onIteration?: (result: ReconcileIterationResult, iteration: number) => void;
}): Promise<void> {
  const pollIntervalMs = args.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  let iteration = 0;

  while (true) {
    if (args.signal?.aborted) return;
    if (args.maxIterations !== undefined && iteration >= args.maxIterations) {
      return;
    }

    let result: ReconcileIterationResult;
    try {
      result = await reconcileStaleOnce({
        rpc: args.rpc,
        ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
        ...(args.staleAfterMs !== undefined
          ? { staleAfterMs: args.staleAfterMs }
          : {}),
      });
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'reconcile worker: iteration crashed, continuing',
      );
      result = {
        attemptsTried: 0,
        attemptsChanged: 0,
        refundsTried: 0,
        refundsChanged: 0,
        errors: 1,
      };
    }

    iteration++;
    args.onIteration?.(result, iteration);

    if (
      result.attemptsTried + result.refundsTried >=
      (args.batchSize ?? DEFAULT_BATCH_SIZE)
    ) {
      continue;
    }

    await new Promise<void>((resolve) => {
      if (args.signal?.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, pollIntervalMs);
      args.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
}
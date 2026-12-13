import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  idempotencyKeys,
  invoices,
  outboxEvents,
  paymentAttempts,
  paymentAttemptTokens,
  quotes,
  refunds,
  sessions,
  walletChallenges,
} from '../db/schema.js';
import { logger } from '../logger.js';

const DEFAULT_POLL_INTERVAL_MS = 60_000;
const REFUND_PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const REFUND_AUTHORIZED_TTL_MS = 24 * 60 * 60 * 1000;
// AUD-008: hard cap on how long an attempt/refund can stay in
// pending_reconciliation before the expiry worker forces it to expired.
// 24h prevents permanent invoice/refundable-balance locks that could
// otherwise only be cleared by an admin.
const MAX_RECONCILIATION_MS = 24 * 60 * 60 * 1000;

export interface ExpiryIterationResult {
  invoicesExpired: number;
  attemptsExpired: number;
  refundsExpired: number;
  /** AUD-023: active quotes transitioned to 'expired'. */
  quotesExpired: number;
  /** AUD-023: total ephemeral rows pruned (challenges, sessions, tokens, idempotency). */
  retentionPruned: number;
  errors: number;
}

export async function expireStaleOnce(): Promise<ExpiryIterationResult> {
  const now = new Date();
  let invoicesExpired = 0;
  let attemptsExpired = 0;
  let refundsExpired = 0;
  let quotesExpired = 0;
  let retentionPruned = 0;
  let errors = 0;

  // ===== 1. Expire payment attempts (preparing / awaiting_signature) =====
  try {
    const expiredAttempts = await db
      .update(paymentAttempts)
      .set({ status: 'expired', updatedAt: now })
      .where(
        and(
          inArray(paymentAttempts.status, [
            'awaiting_signature',
            'preparing',
          ]),
          lt(paymentAttempts.expiresAt, now),
        ),
      )
      .returning({ id: paymentAttempts.id });
    attemptsExpired = expiredAttempts.length;
  } catch (err) {
    errors++;
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'expiry worker: attempt expiry failed',
    );
  }

  // ===== 1b. AUD-008: Expire pending_reconciliation attempts =====
  // Attempts stuck in pending_reconciliation past the TTL are forced to
  // expired. That releases the payment_attempts_one_active_per_invoice_uq
  // slot so a fresh attempt can be made. Any funds that arrive later are
  // treated as unmatched deposits (merchant must reconcile manually).
  try {
    const reconCutoff = new Date(now.getTime() - MAX_RECONCILIATION_MS);
    const expiredRecon = await db
      .update(paymentAttempts)
      .set({ status: 'expired', updatedAt: now })
      .where(
        and(
          inArray(paymentAttempts.status, ['pending_reconciliation']),
          lt(paymentAttempts.updatedAt, reconCutoff),
        ),
      )
      .returning({ id: paymentAttempts.id });
    attemptsExpired += expiredRecon.length;
  } catch (err) {
    errors++;
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'expiry worker: reconciliation TTL expiry failed',
    );
  }

  // ===== 2. Expire invoices (atomic — AUD-008) =====
  // AUD-008: the pre-fix code did SELECT then UPDATE. A concurrent
  // settlement could mark the invoice 'paid' between SELECT and UPDATE,
  // and the UPDATE would clobber 'paid' with 'expired'. The single atomic
  // UPDATE below re-evaluates all conditions at update time, and Postgres
  // READ COMMITTED re-checks the WHERE clause after acquiring row locks.
  try {
    const expiredIds = await db.transaction(async (tx) => {
      const expired = await tx
        .update(invoices)
        .set({ status: 'expired', updatedAt: now })
        .where(
          and(
            inArray(invoices.status, ['open', 'partially_paid']),
            lt(invoices.expiresAt, now),
            sql`NOT EXISTS (
              SELECT 1 FROM ${paymentAttempts}
              WHERE ${paymentAttempts.invoiceId} = ${invoices.id}
                AND ${paymentAttempts.status} IN (
                  'preparing', 'awaiting_signature',
                  'submitted', 'confirming', 'pending_reconciliation'
                )
            )`,
          ),
        )
        .returning({ id: invoices.id });

      const ids = expired.map((r) => r.id);
      if (ids.length === 0) return [];

      await tx.insert(outboxEvents).values(
        ids.map((id) => ({
          eventType: 'InvoiceExpired',
          aggregateType: 'invoice',
          aggregateId: id,
          payload: { invoiceId: id },
          status: 'pending',
          availableAt: now,
        })),
      );

      return ids;
    });

    invoicesExpired = expiredIds.length;
  } catch (err) {
    errors++;
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'expiry worker: invoice expiry failed',
    );
  }

  // ===== 3. Expire refunds (pending / authorized) =====
  try {
    const pendingCutoff = new Date(now.getTime() - REFUND_PENDING_TTL_MS);
    const expiredPending = await db
      .update(refunds)
      .set({ status: 'expired', updatedAt: now })
      .where(
        and(
          inArray(refunds.status, ['pending']),
          lt(refunds.createdAt, pendingCutoff),
        ),
      )
      .returning({ id: refunds.id });

    const authorizedCutoff = new Date(
      now.getTime() - REFUND_AUTHORIZED_TTL_MS,
    );
    const expiredAuthorized = await db
      .update(refunds)
      .set({ status: 'expired', updatedAt: now })
      .where(
        and(
          inArray(refunds.status, ['authorized']),
          isNull(refunds.transactionId),
          lt(refunds.authorizedAt, authorizedCutoff),
        ),
      )
      .returning({ id: refunds.id });

    refundsExpired = expiredPending.length + expiredAuthorized.length;
  } catch (err) {
    errors++;
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'expiry worker: refund expiry failed',
    );
  }

  // ===== 3b. AUD-008: Expire pending_reconciliation refunds =====
  try {
    const reconCutoff = new Date(now.getTime() - MAX_RECONCILIATION_MS);
    const expiredRecon = await db
      .update(refunds)
      .set({ status: 'expired', updatedAt: now })
      .where(
        and(
          inArray(refunds.status, ['pending_reconciliation']),
          lt(refunds.updatedAt, reconCutoff),
        ),
      )
      .returning({ id: refunds.id });
    refundsExpired += expiredRecon.length;
  } catch (err) {
    errors++;
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'expiry worker: reconciliation TTL refund expiry failed',
    );
  }

  // ===== 4. AUD-023: Expire active quotes past their TTL =====
  // Quotes have a 60s TTL; without this they accumulate as stale 'active'
  // rows forever. Only 'active' → 'expired' is allowed by the state
  // machine; 'consumed' stays consumed (they're referenced by attempts).
  try {
    const expiredQuotes = await db
      .update(quotes)
      .set({ status: 'expired' })
      .where(
        and(
          eq(quotes.status, 'active'),
          lt(quotes.expiresAt, now),
        ),
      )
      .returning({ id: quotes.id });
    quotesExpired = expiredQuotes.length;
  } catch (err) {
    errors++;
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'expiry worker: quote expiry failed',
    );
  }

  // ===== 5. AUD-023: Retention pruning of ephemeral rows =====
  // These tables accumulate one row per auth attempt / payment attempt /
  // idempotent API call. Rows past their expiry serve no purpose — the
  // lookup either fails (challenge replayed) or is redundant (session
  // already expired on read). Prune to bound growth.
  // Retention windows:
  //   wallet_challenges:         pruned 24h past expires_at (audit trail)
  //   sessions:                  pruned 30 days past expires_at (matching TTL)
  //   payment_attempt_tokens:    pruned immediately past expires_at
  //   idempotency_keys:          pruned immediately past expires_at
  try {
    const challengesCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const challengesPruned = await db
      .delete(walletChallenges)
      .where(lt(walletChallenges.expiresAt, challengesCutoff))
      .returning({ id: walletChallenges.id });
    retentionPruned += challengesPruned.length;

    const sessionsCutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const sessionsPruned = await db
      .delete(sessions)
      .where(lt(sessions.expiresAt, sessionsCutoff))
      .returning({ id: sessions.id });
    retentionPruned += sessionsPruned.length;

    const tokensPruned = await db
      .delete(paymentAttemptTokens)
      .where(lt(paymentAttemptTokens.expiresAt, now))
      .returning({ id: paymentAttemptTokens.id });
    retentionPruned += tokensPruned.length;

    const idempotencyPruned = await db
      .delete(idempotencyKeys)
      .where(lt(idempotencyKeys.expiresAt, now))
      .returning({ id: idempotencyKeys.id });
    retentionPruned += idempotencyPruned.length;
  } catch (err) {
    errors++;
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'expiry worker: retention prune failed',
    );
  }

  return {
    invoicesExpired,
    attemptsExpired,
    refundsExpired,
    quotesExpired,
    retentionPruned,
    errors,
  };
}

export async function runExpiryWorker(
  args: {
    pollIntervalMs?: number;
    maxIterations?: number;
    signal?: AbortSignal;
    onIteration?: (result: ExpiryIterationResult, iteration: number) => void;
  } = {},
): Promise<void> {
  const pollIntervalMs = args.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  let iteration = 0;

  while (true) {
    if (args.signal?.aborted) return;
    if (args.maxIterations !== undefined && iteration >= args.maxIterations) {
      return;
    }

    let result: ExpiryIterationResult;
    try {
      result = await expireStaleOnce();
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'expiry worker: iteration crashed, continuing',
      );
      result = {
        invoicesExpired: 0,
        attemptsExpired: 0,
        refundsExpired: 0,
        quotesExpired: 0,
        retentionPruned: 0,
        errors: 1,
      };
    }

    iteration++;
    args.onIteration?.(result, iteration);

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
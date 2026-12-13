import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { blockchainTransactions, paymentAttempts } from '../db/schema.js';
import {
  ConflictError,
  ServiceUnavailableError,
  ValidationError,
} from '../errors.js';
import type { SolanaRpc } from '../solana/rpc.js';
import { verifySignedTransaction } from '../solana/signed-tx.js';
import { logger } from '../logger.js';
import type { PaymentAttemptRecord } from './attempts.js';

export interface SubmitResult {
  signature: string;
  broadcast: boolean;
  replayed: boolean;
}

export async function submitSignedTransaction(args: {
  attempt: PaymentAttemptRecord;
  network: string;
  signedTransactionBase64: string;
  rpc: SolanaRpc;
  enableLiveSubmission: boolean;
}): Promise<SubmitResult> {
  const {
    attempt,
    network,
    signedTransactionBase64,
    rpc,
    enableLiveSubmission,
  } = args;

  // AUD-001: reject early if this attempt has never been prepared. An
  // attacker with a payment link can create an attempt, sign an arbitrary
  // transaction (including a 0-lamport self-transfer), and submit it. The
  // hash binding below is what closes that hole.
  if (attempt.preparedMessageHash === null) {
    throw new ConflictError(
      'attempt has not been prepared; call /prepare before /submit',
      'ATTEMPT_NOT_PREPARED',
    );
  }

  let decoded;
  try {
    decoded = verifySignedTransaction({
      signedTransactionBase64,
      expectedFeePayer: attempt.customerWallet,
      expectedMessageHash: attempt.preparedMessageHash,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'invalid signature';
    if (msg.includes('does not match prepared message')) {
      throw new ValidationError(msg, 'MESSAGE_HASH_MISMATCH');
    }
    throw new ValidationError(msg, 'INVALID_SIGNATURE');
  }

  const signature = decoded.signature;

  const [existing] = await db
    .select()
    .from(blockchainTransactions)
    .where(
      and(
        eq(blockchainTransactions.network, network),
        eq(blockchainTransactions.signature, signature),
      ),
    )
    .limit(1);

  if (existing) {
    if (existing.paymentAttemptId === attempt.id) {
      return { signature, broadcast: true, replayed: true };
    }
    throw new ConflictError(
      'signature is already associated with a different payment attempt',
      'SIG_ALREADY_USED',
    );
  }

  if (attempt.status !== 'awaiting_signature') {
    throw new ConflictError(
      `attempt is in status ${attempt.status}, expected awaiting_signature`,
      'ILLEGAL_TRANSITION',
    );
  }

  if (!enableLiveSubmission) {
    throw new ServiceUnavailableError(
      'live transaction submission is disabled on this environment',
      'LIVE_SUBMISSION_DISABLED',
    );
  }

  await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(paymentAttempts)
      .set({ status: 'submitted', updatedAt: new Date() })
      .where(
        and(
          eq(paymentAttempts.id, attempt.id),
          eq(paymentAttempts.status, 'awaiting_signature'),
        ),
      )
      .returning({ id: paymentAttempts.id });

    if (!updated) {
      throw new ConflictError(
        'attempt is no longer awaiting_signature',
        'ILLEGAL_TRANSITION',
      );
    }

    await tx.insert(blockchainTransactions).values({
      paymentAttemptId: attempt.id,
      network,
      signature,
      transactionType: 'payment',
      status: 'submitted',
      submittedAt: new Date(),
    });
  });

  let broadcast = false;
  try {
    await rpc.sendRawTransaction({
      signedTransactionBase64,
      commitment: 'confirmed',
    });
    broadcast = true;
  } catch (err) {
    // AUD-020 (enhanced 2026-12-11): log broadcast failures with the full
    // diagnostic chain — simulation logs, cause, structured error fields.
    // Preflight rejections from the RPC carry the actual reason (which
    // program/instruction failed, error code) in `.logs` or `.context.logs`.
    // Logging only `err.message` loses that, making production failures
    // undiagnosable. Per ADR-020, the DB row remains 'submitted' and
    // reconciliation resolves via on-chain signature lookup.
    logger.warn(
      {
        attemptId: attempt.id,
        signature,
        err: err instanceof Error ? err.message : String(err),
        diagnostics: extractRpcErrorDiagnostics(err),
      },
      'submitSignedTransaction: rpc.sendRawTransaction failed; deferring to reconciliation',
    );
    // broadcast stays false (initial value).
  }

  return { signature, broadcast, replayed: false };
}

/**
 * Walk the error chain and extract everything useful for diagnosing RPC
 * preflight rejections: simulation logs, context.err, structured fields.
 * Never throws — returns an empty object on any parse failure.
 */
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
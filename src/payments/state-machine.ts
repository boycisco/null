import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { paymentAttempts } from '../db/schema.js';
import { ConflictError, NotFoundError } from '../errors.js';
import type { AttemptStatus, PaymentAttemptRecord } from './attempts.js';

/**
 * Canonical transition matrix (ADR-038, ADR-053).
 *
 * `TRANSITIONS[from]` lists states that `from` may transition into. Empty
 * array = terminal. Adding an edge is a product decision; removing one is
 * a breaking change. Both require a superseding ADR — callers rely on
 * these transitions being legal.
 *
 * Notes on specific edges:
 *
 *   preparing → rejected      — server-side validation failed before a
 *                                transaction was built.
 *   preparing → expired       — attempt sat in preparing past its timeout.
 *   submitted → failed        — ALLOWED, but the caller MUST have
 *                                definitive on-chain failure evidence
 *                                (finalized err from the RPC). ADR-020
 *                                forbids inferring failure from timeouts.
 *   submitted → pending_recon — RPC timeout or ambiguous response.
 *   submitted → succeeded     — FORBIDDEN. Every success goes through
 *                                `confirming` so the state change is
 *                                recorded with explicit evidence.
 *   pending_recon → expired   — worker gave up after a bounded window.
 *                                Releases the invoice reservation
 *                                (ADR-018); a fresh attempt may be made.
 *
 * Total legal edges: 18. If you change this, update the counts in
 * tests/state-machine.test.ts.
 */
export const TRANSITIONS: Readonly<
  Record<AttemptStatus, readonly AttemptStatus[]>
> = {
  preparing: ['awaiting_signature', 'rejected', 'expired'],
  awaiting_signature: [
    'submitted',
    'customer_rejected',
    'expired',
    'rejected',
  ],
  submitted: ['confirming', 'failed', 'pending_reconciliation'],
  confirming: [
    'succeeded',
    'underpaid',
    'failed',
    'pending_reconciliation',
  ],
  pending_reconciliation: ['succeeded', 'underpaid', 'failed', 'expired'],
  succeeded: [],
  underpaid: [],
  failed: [],
  expired: [],
  customer_rejected: [],
  rejected: [],
};

const TERMINAL: ReadonlySet<AttemptStatus> = new Set([
  'succeeded',
  'underpaid',
  'failed',
  'expired',
  'customer_rejected',
  'rejected',
]);

export function isTerminal(status: AttemptStatus): boolean {
  return TERMINAL.has(status);
}

export function canTransition(
  from: AttemptStatus,
  to: AttemptStatus,
): boolean {
  return (TRANSITIONS[from] ?? []).includes(to);
}

export function allowedNextStates(from: AttemptStatus): AttemptStatus[] {
  return [...(TRANSITIONS[from] ?? [])];
}

/**
 * States from which `to` is a legal transition. Used as the CAS guard:
 *
 *   UPDATE payment_attempts
 *      SET status = $to
 *    WHERE id = $attemptId
 *      AND status IN (allowedPredecessors($to))
 *
 * If zero rows are updated, someone else already transitioned the attempt
 * (or it doesn't exist). We diagnose with one read after the fact.
 */
function allowedPredecessors(to: AttemptStatus): AttemptStatus[] {
  const result: AttemptStatus[] = [];
  for (const from of Object.keys(TRANSITIONS) as AttemptStatus[]) {
    if (TRANSITIONS[from].includes(to)) result.push(from);
  }
  return result;
}

/**
 * Atomically transition a payment attempt to `to`.
 *
 * Returns the updated record on success. Throws:
 *
 *   NotFoundError    — no attempt with that id
 *   ConflictError    — the attempt exists, but its current status is not
 *                      in `allowedPredecessors(to)` (ILLEGAL_TRANSITION)
 *
 * The update is a compare-and-swap: two concurrent callers racing on the
 * same attempt will have exactly one succeed. The loser sees a
 * ConflictError describing the state it observed post-race.
 */
export async function transition(args: {
  attemptId: string;
  to: AttemptStatus;
}): Promise<PaymentAttemptRecord> {
  const predecessors = allowedPredecessors(args.to);
  if (predecessors.length === 0) {
    throw new ConflictError(
      `no state can transition to ${args.to}`,
      'NO_LEGAL_PREDECESSOR',
    );
  }

  const [updated] = await db
    .update(paymentAttempts)
    .set({ status: args.to, updatedAt: new Date() })
    .where(
      and(
        eq(paymentAttempts.id, args.attemptId),
        inArray(paymentAttempts.status, predecessors),
      ),
    )
    .returning();

  if (updated) return toRecord(updated);

  // CAS failed. Diagnose.
  const [current] = await db
    .select({ status: paymentAttempts.status })
    .from(paymentAttempts)
    .where(eq(paymentAttempts.id, args.attemptId))
    .limit(1);

  if (!current) {
    throw new NotFoundError('payment attempt not found');
  }

  throw new ConflictError(
    `cannot transition attempt from ${current.status} to ${args.to}`,
    'ILLEGAL_TRANSITION',
  );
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

// =============================================================================
// Named helpers — thin wrappers around `transition`
// =============================================================================

export const markAwaitingSignature = (attemptId: string) =>
  transition({ attemptId, to: 'awaiting_signature' });
export const markSubmitted = (attemptId: string) =>
  transition({ attemptId, to: 'submitted' });
export const markConfirming = (attemptId: string) =>
  transition({ attemptId, to: 'confirming' });
export const markSucceeded = (attemptId: string) =>
  transition({ attemptId, to: 'succeeded' });
export const markUnderpaid = (attemptId: string) =>
  transition({ attemptId, to: 'underpaid' });
export const markFailed = (attemptId: string) =>
  transition({ attemptId, to: 'failed' });
export const markExpired = (attemptId: string) =>
  transition({ attemptId, to: 'expired' });
export const markCustomerRejected = (attemptId: string) =>
  transition({ attemptId, to: 'customer_rejected' });
export const markRejected = (attemptId: string) =>
  transition({ attemptId, to: 'rejected' });
export const markPendingReconciliation = (attemptId: string) =>
  transition({ attemptId, to: 'pending_reconciliation' });

/**
 * AUD-001: atomically transition an attempt to `awaiting_signature` AND
 * record the SHA-256 of the compiled message bytes returned by `/prepare`.
 *
 * Allowed from `preparing` (first prepare) and `awaiting_signature`
 * (re-prepare — overwrites the previous hash, invalidating any signature
 * the customer produced against the earlier message).
 *
 * Called by `routes/pay.ts` AFTER the transaction has been successfully
 * built. If the build fails (e.g. RPC error), no state change occurs.
 */
export async function markPrepared(args: {
  attemptId: string;
  messageHash: string;
}): Promise<PaymentAttemptRecord> {
  const [updated] = await db
    .update(paymentAttempts)
    .set({
      status: 'awaiting_signature',
      preparedMessageHash: args.messageHash,
      preparedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(paymentAttempts.id, args.attemptId),
        inArray(paymentAttempts.status, ['preparing', 'awaiting_signature']),
      ),
    )
    .returning();

  if (updated) return toRecord(updated);

  const [current] = await db
    .select({ status: paymentAttempts.status })
    .from(paymentAttempts)
    .where(eq(paymentAttempts.id, args.attemptId))
    .limit(1);

  if (!current) {
    throw new NotFoundError('payment attempt not found');
  }

  throw new ConflictError(
    `cannot prepare an attempt in status ${current.status}`,
    'ATTEMPT_NOT_PREPARABLE',
  );
}
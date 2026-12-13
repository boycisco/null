import type { ParsedTransaction } from './types.js';
import { extractSplTransfers } from './transfers.js';

export type RefundVerificationReason =
  | 'OK'
  | 'FAILED_TX'
  | 'NO_TRANSFERS'
  | 'WRONG_MINT'
  | 'SOURCE_MISMATCH'
  | 'DESTINATION_MISMATCH'
  | 'INSUFFICIENT_AMOUNT';

export interface VerifyRefundArgs {
  tx: ParsedTransaction;
  expectedMint: string;
  expectedSourceWallet: string;
  expectedDestinationWallet: string;
  minimumAmountRaw: bigint;
  /** AUD-009: pre-derived ATAs for owner-fallback when RPC omits owner. */
  expectedSourceAta?: string;
  expectedDestinationAta?: string;
}

export type RefundVerificationResult =
  | {
      ok: true;
      actualAmountRaw: bigint;
      slot: number;
      sourceAccount: string;
      destinationAccount: string;
    }
  | {
      ok: false;
      reason: RefundVerificationReason;
      detail?: string;
    };

/**
 * Verify that a finalized transaction is a valid USDC refund.
 *
 * AUD-009 fixes:
 *   - ATA derivation fallback implemented (was documented but missing).
 *   - Multi-transfer loop scans all qualifying transfers before deciding.
 */
export function verifyRefundTransaction(
  args: VerifyRefundArgs,
): RefundVerificationResult {
  const {
    tx,
    expectedMint,
    expectedSourceWallet,
    expectedDestinationWallet,
    minimumAmountRaw,
    expectedSourceAta,
    expectedDestinationAta,
  } = args;

  if (tx.err !== null) {
    return { ok: false, reason: 'FAILED_TX', detail: 'transaction recorded an error' };
  }

  const transfers = extractSplTransfers(tx);
  if (transfers.length === 0) {
    return { ok: false, reason: 'NO_TRANSFERS' };
  }

  const usdcTransfers = transfers.filter(
    (t) => (t.mint ?? resolveMintFromBalances(tx, t.destination)) === expectedMint,
  );
  if (usdcTransfers.length === 0) {
    return {
      ok: false,
      reason: 'WRONG_MINT',
      detail: `no USDC transfers of mint ${expectedMint}`,
    };
  }

  let lastSourceMismatch = '';
  let lastDestMismatch = '';
  let largestValidAmount = 0n;
  let sawAnyValidTransfer = false;

  for (const t of usdcTransfers) {
    const sourceOwner = resolveOwnerOrAta(
      tx,
      t.source,
      expectedSourceAta,
      expectedSourceWallet,
    );
    if (sourceOwner !== expectedSourceWallet) {
      lastSourceMismatch = `source ${t.source} owner is ${sourceOwner ?? '<unknown>'}`;
      continue;
    }

    const destOwner = resolveOwnerOrAta(
      tx,
      t.destination,
      expectedDestinationAta,
      expectedDestinationWallet,
    );
    if (destOwner !== expectedDestinationWallet) {
      lastDestMismatch = `destination ${t.destination} owner is ${destOwner ?? '<unknown>'}`;
      continue;
    }

    sawAnyValidTransfer = true;
    if (t.amountRaw > largestValidAmount) {
      largestValidAmount = t.amountRaw;
    }
    if (t.amountRaw >= minimumAmountRaw) {
      return {
        ok: true,
        actualAmountRaw: t.amountRaw,
        slot: tx.slot,
        sourceAccount: t.source,
        destinationAccount: t.destination,
      };
    }
  }

  if (sawAnyValidTransfer) {
    return {
      ok: false,
      reason: 'INSUFFICIENT_AMOUNT',
      detail: `best valid transfer ${largestValidAmount} < required ${minimumAmountRaw}`,
    };
  }

  if (lastSourceMismatch) {
    return { ok: false, reason: 'SOURCE_MISMATCH', detail: lastSourceMismatch };
  }
  return {
    ok: false,
    reason: 'DESTINATION_MISMATCH',
    detail: lastDestMismatch || 'no matching transfer found',
  };
}

function resolveOwnerOrAta(
  tx: ParsedTransaction,
  account: string,
  expectedAta: string | undefined,
  expectedOwner: string,
): string | null {
  const idx = tx.accountKeys.indexOf(account);
  if (idx >= 0) {
    const post = tx.postTokenBalances.find((b) => b.accountIndex === idx);
    if (post?.owner) return post.owner;
  }
  if (expectedAta !== undefined && account === expectedAta) {
    return expectedOwner;
  }
  return null;
}

function resolveMintFromBalances(tx: ParsedTransaction, account: string): string | null {
  const idx = tx.accountKeys.indexOf(account);
  if (idx < 0) return null;
  const post = tx.postTokenBalances.find((b) => b.accountIndex === idx);
  return post?.mint ?? null;
}
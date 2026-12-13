import type { ParsedTransaction } from './types.js';
import { extractSplTransfers, type SplTransfer } from './transfers.js';

export type VerificationReason =
  | 'OK'
  | 'FAILED_TX'
  | 'NO_TRANSFERS'
  | 'WRONG_MINT'
  | 'DESTINATION_OWNER_MISMATCH'
  | 'DESTINATION_UNVERIFIED'
  | 'INSUFFICIENT_AMOUNT'
  | 'REFERENCE_MISSING';

export interface VerifyPaymentArgs {
  tx: ParsedTransaction;
  expectedMint: string;
  expectedMerchantWallet: string;
  expectedMerchantAta: string;
  minimumOutputRaw: bigint;
  expectedReference?: string;
}

export type VerificationResult =
  | {
      ok: true;
      actualAmountRaw: bigint;
      surplusRaw: bigint;
      slot: number;
      destinationAccount: string;
      transferCount: number;
    }
  | {
      ok: false;
      reason: VerificationReason;
      detail?: string;
      actualAmountRaw?: bigint;
    };

/**
 * Strict verification for direct USDC payments (ADR-052).
 *
 * Rejects the entire transaction if ANY USDC transfer goes to an
 * account that is not owned by the merchant. This is safe for direct
 * payments, which should only contain a single transfer.
 */
export function verifyPayment(args: VerifyPaymentArgs): VerificationResult {
  const { tx, expectedMint, expectedMerchantWallet, expectedMerchantAta, minimumOutputRaw } = args;

  if (tx.err !== null) {
    return { ok: false, reason: 'FAILED_TX', detail: 'transaction recorded an error' };
  }
  // AUD-011: if the attempt has a payment reference, the finalized tx MUST
  // contain it. This proves the tx was constructed against this specific
  // attempt (not a look-alike from another invoice).
  if (args.expectedReference && !tx.accountKeys.includes(args.expectedReference)) {
    return {
      ok: false,
      reason: 'REFERENCE_MISSING',
      detail: `expected reference ${args.expectedReference} not present`,
    };
  }

  const allTransfers = extractSplTransfers(tx);
  if (allTransfers.length === 0) {
    return { ok: false, reason: 'NO_TRANSFERS' };
  }

  const matching = allTransfers.filter((t) => (t.mint ?? resolveMintFromBalances(tx, t.destination)) === expectedMint);
  if (matching.length === 0) {
    return { ok: false, reason: 'WRONG_MINT', detail: `no transfers of mint ${expectedMint}` };
  }

  const counted: SplTransfer[] = [];
  for (const t of matching) {
    const check = verifyDestinationOwner({
      tx,
      destination: t.destination,
      expectedOwner: expectedMerchantWallet,
      expectedAta: expectedMerchantAta,
    });

    if (check === 'mismatch') {
      return { ok: false, reason: 'DESTINATION_OWNER_MISMATCH', detail: `destination ${t.destination} is owned by a different wallet` };
    }
    if (check === 'unverified') {
      return { ok: false, reason: 'DESTINATION_UNVERIFIED', detail: `destination ${t.destination} could not be verified as merchant-owned` };
    }
    counted.push(t);
  }

  let total = 0n;
  for (const t of counted) total += t.amountRaw;

  if (total < minimumOutputRaw) {
    return { ok: false, reason: 'INSUFFICIENT_AMOUNT', detail: `received ${total} < required ${minimumOutputRaw}`, actualAmountRaw: total };
  }

  return {
    ok: true,
    actualAmountRaw: total,
    surplusRaw: total - minimumOutputRaw,
    slot: tx.slot,
    destinationAccount: counted[0]!.destination,
    transferCount: counted.length,
  };
}

/**
 * Swap-aware verification (ADR-063).
 *
 * Relaxes the ADR-052 strict policy. Jupiter swaps include intermediate
 * transfers to liquidity pools (e.g., SOL -> wSOL -> Pool -> USDC -> Merchant).
 * We do not fail on intermediate transfers.
 *
 * Instead, we iterate *backwards* through the USDC transfers and find the
 * first one that successfully proves ownership by the merchant. This is
 * guaranteed to be the final output of the swap.
 */
export function verifySwapPayment(args: VerifyPaymentArgs): VerificationResult {
  const { tx, expectedMint, expectedMerchantWallet, expectedMerchantAta, minimumOutputRaw } = args;

  if (tx.err !== null) {
    return { ok: false, reason: 'FAILED_TX', detail: 'transaction recorded an error' };
  }
  // AUD-011: if the attempt has a payment reference, the finalized tx MUST
  // contain it. This proves the tx was constructed against this specific
  // attempt (not a look-alike from another invoice).
  if (args.expectedReference && !tx.accountKeys.includes(args.expectedReference)) {
    return {
      ok: false,
      reason: 'REFERENCE_MISSING',
      detail: `expected reference ${args.expectedReference} not present`,
    };
  }

  const allTransfers = extractSplTransfers(tx);
  if (allTransfers.length === 0) {
    return { ok: false, reason: 'NO_TRANSFERS' };
  }

  const matching = allTransfers.filter((t) => (t.mint ?? resolveMintFromBalances(tx, t.destination)) === expectedMint);
  if (matching.length === 0) {
    return { ok: false, reason: 'WRONG_MINT', detail: `no transfers of mint ${expectedMint}` };
  }

  let finalTransfer: SplTransfer | null = null;

  // Iterate backwards: the last valid transfer to the merchant is the output
  for (let i = matching.length - 1; i >= 0; i--) {
    const t = matching[i]!;
    const check = verifyDestinationOwner({
      tx,
      destination: t.destination,
      expectedOwner: expectedMerchantWallet,
      expectedAta: expectedMerchantAta,
    });

    if (check === 'ok') {
      finalTransfer = t;
      break;
    }
    // We intentionally ignore 'mismatch' and 'unverified' here because
    // intermediate transfers to pools will naturally fail these checks.
  }

  if (!finalTransfer) {
    return {
      ok: false,
      reason: 'DESTINATION_UNVERIFIED',
      detail: `no transfer to merchant found in swap transaction`,
    };
  }

  if (finalTransfer.amountRaw < minimumOutputRaw) {
    return {
      ok: false,
      reason: 'INSUFFICIENT_AMOUNT',
      detail: `received ${finalTransfer.amountRaw} < required ${minimumOutputRaw}`,
      actualAmountRaw: finalTransfer.amountRaw,
    };
  }

  return {
    ok: true,
    actualAmountRaw: finalTransfer.amountRaw,
    surplusRaw: finalTransfer.amountRaw - minimumOutputRaw,
    slot: tx.slot,
    destinationAccount: finalTransfer.destination,
    transferCount: 1,
  };
}

function verifyDestinationOwner(args: {
  tx: ParsedTransaction;
  destination: string;
  expectedOwner: string;
  expectedAta: string;
}): 'ok' | 'mismatch' | 'unverified' {
  const { tx, destination, expectedOwner, expectedAta } = args;

  const idx = tx.accountKeys.indexOf(destination);
  if (idx >= 0) {
    const post = tx.postTokenBalances.find((b) => b.accountIndex === idx);
    if (post) {
      if (post.owner === null) return 'unverified';
      if (post.owner === expectedOwner) return 'ok';
      return 'mismatch';
    }
  }

  if (destination === expectedAta) return 'ok';
  return 'unverified';
}

function resolveMintFromBalances(tx: ParsedTransaction, account: string): string | null {
  const idx = tx.accountKeys.indexOf(account);
  if (idx < 0) return null;
  const post = tx.postTokenBalances.find((b) => b.accountIndex === idx);
  return post?.mint ?? null;
}
import { ValidationError } from '../errors.js';
import type { SwapQuote } from '../swaps/types.js';

/**
 * AUD-002: compute swap quote math using ExactOut semantics.
 *
 * The pre-fix code did:
 *   1. ExactOut(amount=outstanding, slippage=50)  → inAmount
 *   2. ExactIn(amount=inAmount, slippage=50)      → otherAmountThreshold
 *   3. Throw PRICE_MOVED if otherAmountThreshold < outstanding
 *
 * Step 3 was GUARANTEED to fail on real Jupiter for any slippageBps > 0,
 * because ExactIn's otherAmountThreshold is the OUTPUT FLOOR with slippage
 * applied: floor(outAmount * (1 - slippageBps/10000)). For outAmount
 * approximately equal to outstanding and slippageBps=50, that's roughly
 * 99.5% of outstanding — always < outstanding.
 *
 * Correct approach — single ExactOut call:
 *   - outAmount             = exact requested output (== outstanding)
 *   - inAmount              = estimated input at mid price
 *   - otherAmountThreshold  = MAXIMUM acceptable input (input ceiling with
 *                             slippage applied — opposite semantics from
 *                             ExactIn's output floor)
 *
 * On-chain ExactOut swaps deliver EXACTLY outAmount USDC and take at most
 * otherAmountThreshold input. Therefore minimumOutputRaw = outAmount is
 * the correct verification floor.
 */
export interface ExactOutSwapQuote {
  /** Estimated input at mid price (stored for UI display). */
  inputAmountRaw: bigint;
  /** Exact output requested (must equal outstanding). */
  expectedOutputRaw: bigint;
  /** Verification floor — equals outAmount under ExactOut semantics. */
  minimumOutputRaw: bigint;
}

export function buildExactOutSwapQuote(args: {
  outstanding: bigint;
  exactOut: SwapQuote;
}): ExactOutSwapQuote {
  const { outstanding, exactOut } = args;

  if (outstanding <= 0n) {
    throw new ValidationError(
      `outstanding must be positive, got ${outstanding}`,
      'INVALID_AMOUNT',
    );
  }

  if (exactOut.outAmount !== outstanding) {
    throw new ValidationError(
      `swap provider returned outAmount ${exactOut.outAmount}, expected ${outstanding}`,
      'PRICE_MOVED',
    );
  }

  if (exactOut.inAmount <= 0n) {
    throw new ValidationError(
      'swap provider returned non-positive inAmount',
      'PRICE_MOVED',
    );
  }

  return {
    inputAmountRaw: exactOut.inAmount,
    expectedOutputRaw: exactOut.outAmount,
    minimumOutputRaw: exactOut.outAmount,
  };
}
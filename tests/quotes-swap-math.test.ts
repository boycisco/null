import { describe, expect, it } from 'vitest';
import { buildExactOutSwapQuote } from '../src/quotes/swap-math.js';
import { ValidationError } from '../src/errors.js';
import type { SwapQuote } from '../src/swaps/types.js';

function makeExactOutQuote(args: {
  outAmount: bigint;
  inAmount: bigint;
  slippageBps: number;
  priceImpactPct?: string;
}): SwapQuote {
  // Jupiter ExactOut semantics: otherAmountThreshold is MAX INPUT = inAmount + slippage buffer.
  const buffer = (args.inAmount * BigInt(args.slippageBps)) / 10_000n;
  return {
    inputMint: 'So11111111111111111111111111111111111111112',
    outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    inAmount: args.inAmount,
    outAmount: args.outAmount,
    otherAmountThreshold: args.inAmount + buffer,
    slippageBps: args.slippageBps,
    priceImpactPct: args.priceImpactPct ?? '0.1',
    routePlan: [],
  };
}

describe('buildExactOutSwapQuote (AUD-002)', () => {
  it('produces minimumOutputRaw === outstanding for a valid ExactOut quote', () => {
    const outstanding = 100_000_000n; // 100 USDC
    const quote = makeExactOutQuote({
      outAmount: outstanding,
      inAmount: 500_000_000n, // 0.5 SOL at ~$200/SOL
      slippageBps: 50,
    });
    const result = buildExactOutSwapQuote({ outstanding, exactOut: quote });
    expect(result.minimumOutputRaw).toBe(outstanding);
    expect(result.expectedOutputRaw).toBe(outstanding);
    expect(result.inputAmountRaw).toBe(500_000_000n);
  });

  it('REGRESSION AUD-002: does not self-reject under realistic Jupiter ExactOut slippage', () => {
    // This is the exact scenario the pre-fix code self-rejected on.
    // Old flow: ExactOut → ExactIn(unpadded inAmount) → otherAmountThreshold
    //   = floor(outAmount * 0.995) ≈ 99.5 USDC < 100 USDC → PRICE_MOVED.
    // New flow: ExactOut only → minimumOutputRaw = outAmount = outstanding.
    const outstanding = 100_000_000n;
    const quote = makeExactOutQuote({
      outAmount: outstanding,
      inAmount: 510_000_000n,
      slippageBps: 50,
    });
    const result = buildExactOutSwapQuote({ outstanding, exactOut: quote });
    expect(result.minimumOutputRaw).toBe(outstanding);
    expect(result.minimumOutputRaw >= outstanding).toBe(true);
  });

  it('rejects when provider outAmount differs from outstanding', () => {
    const outstanding = 100_000_000n;
    const quote = makeExactOutQuote({
      outAmount: 99_000_000n,
      inAmount: 500_000_000n,
      slippageBps: 50,
    });
    expect(() => buildExactOutSwapQuote({ outstanding, exactOut: quote })).toThrow(
      ValidationError,
    );
  });

  it('rejects non-positive inAmount', () => {
    const outstanding = 100_000_000n;
    const quote: SwapQuote = {
      inputMint: 'So11111111111111111111111111111111111111112',
      outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      inAmount: 0n,
      outAmount: outstanding,
      otherAmountThreshold: 0n,
      slippageBps: 50,
      priceImpactPct: '0',
      routePlan: [],
    };
    expect(() => buildExactOutSwapQuote({ outstanding, exactOut: quote })).toThrow(
      ValidationError,
    );
  });

  it('rejects non-positive outstanding', () => {
    const outstanding = 0n;
    const quote = makeExactOutQuote({
      outAmount: 0n,
      inAmount: 0n,
      slippageBps: 50,
    });
    expect(() => buildExactOutSwapQuote({ outstanding, exactOut: quote })).toThrow(
      ValidationError,
    );
  });

  it('guarantees minimumOutputRaw >= outstanding for every positive case', () => {
    // Property test over a range of inputs.
    const cases: Array<{ out: bigint; inp: bigint }> = [
      { out: 1n, inp: 1n },
      { out: 1_000_000n, inp: 2_000_000n },
      { out: 100_000_000n, inp: 500_000_000n },
      { out: 1_000_000_000_000n, inp: 5_000_000_000_000n },
    ];
    for (const c of cases) {
      const quote = makeExactOutQuote({
        outAmount: c.out,
        inAmount: c.inp,
        slippageBps: 50,
      });
      const result = buildExactOutSwapQuote({ outstanding: c.out, exactOut: quote });
      expect(result.minimumOutputRaw >= c.out).toBe(true);
    }
  });
});
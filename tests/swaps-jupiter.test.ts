import { describe, expect, it } from 'vitest';
import { JupiterSwapProvider } from '../src/swaps/jupiter.js';
import { NoopSwapProvider } from '../src/swaps/noop.js';
import { UnsupportedPairError } from '../src/swaps/types.js';
import { ProviderError } from '../src/pricing/types.js';

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const CUSTOMER = 'CustWallet111';
const MERCHANT_ATA = 'UsdcAtaMerchant111';

const SAMPLE_RESPONSE = {
  inputMint: SOL_MINT,
  outputMint: USDC_MINT,
  inAmount: '100000000',
  outAmount: '15000000',
  otherAmountThreshold: '14925000',
  slippageBps: 50,
  priceImpactPct: '0.001',
  routePlan: [],
  computeBudgetInstructions: [],
  setupInstructions: [],
  swapInstruction: {
    programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
    accounts: [],
    data: '',
  },
  cleanupInstruction: null,
  otherInstructions: [],
  addressesByLookupTableAddress: {},
};

function makeFetch(body: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

describe('JupiterSwapProvider - parsing', () => {
  it('parses a valid /build response into a SwapQuote', async () => {
    const provider = new JupiterSwapProvider({ fetchFn: makeFetch(SAMPLE_RESPONSE) });
    const quote = await provider.getQuote({
      inputMint: SOL_MINT,
      outputMint: USDC_MINT,
      amount: 100_000_000n,
      slippageBps: 50,
    });

    expect(quote.inAmount).toBe(100_000_000n);
    expect(quote.outAmount).toBe(15_000_000n);
    expect(quote.otherAmountThreshold).toBe(14_925_000n);
    expect(quote.slippageBps).toBe(50);
  });

  it('sends the correct query parameters to /quote', async () => {
    let observedUrl = '';
    const captureFetch = (async (url: string | URL) => {
      const urlStr = String(url);
      if (urlStr.includes('/quote?')) {
        observedUrl = urlStr;
      }
      return new Response(JSON.stringify(SAMPLE_RESPONSE), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const provider = new JupiterSwapProvider({ fetchFn: captureFetch });
    await provider.getQuote({
      inputMint: SOL_MINT,
      outputMint: USDC_MINT,
      amount: 100_000_000n,
      slippageBps: 50,
    });

    const parsed = new URL(observedUrl);
    expect(parsed.searchParams.get('inputMint')).toBe(SOL_MINT);
    expect(parsed.searchParams.get('outputMint')).toBe(USDC_MINT);
    expect(parsed.searchParams.get('amount')).toBe('100000000');
    expect(parsed.searchParams.get('slippageBps')).toBe('50');
  });
});

describe('JupiterSwapProvider - errors', () => {
  it('throws UnsupportedPairError on "No routes found"', async () => {
    const provider = new JupiterSwapProvider({
      fetchFn: makeFetch({ error: 'No routes found' }, 400),
    });
    await expect(
      provider.getQuote({
        inputMint: SOL_MINT,
        outputMint: USDC_MINT,
        amount: 1_000_000n,
        slippageBps: 50,
      }),
    ).rejects.toThrow(UnsupportedPairError);
  });

  it('throws ProviderError on other HTTP errors', async () => {
    const provider = new JupiterSwapProvider({
      fetchFn: makeFetch({ error: 'rate limited' }, 429),
    });
    await expect(
      provider.getQuote({
        inputMint: SOL_MINT,
        outputMint: USDC_MINT,
        amount: 1_000_000n,
        slippageBps: 50,
      }),
    ).rejects.toThrow(ProviderError);
  });

  it('rejects non-positive amount', async () => {
    const provider = new JupiterSwapProvider({ fetchFn: makeFetch(SAMPLE_RESPONSE) });
    await expect(
      provider.getQuote({
        inputMint: SOL_MINT,
        outputMint: USDC_MINT,
        amount: 0n,
        slippageBps: 50,
      }),
    ).rejects.toThrow(/positive/);
  });

  it('rejects out-of-range slippage', async () => {
    const provider = new JupiterSwapProvider({ fetchFn: makeFetch(SAMPLE_RESPONSE) });
    await expect(
      provider.getQuote({
        inputMint: SOL_MINT,
        outputMint: USDC_MINT,
        amount: 1n,
        slippageBps: 20_000,
      }),
    ).rejects.toThrow(/slippageBps/);
  });

  it('rejects a malformed response missing required fields', async () => {
    const provider = new JupiterSwapProvider({
      fetchFn: makeFetch({ inputMint: SOL_MINT }), // missing inAmount/outAmount
    });
    await expect(
      provider.getQuote({
        inputMint: SOL_MINT,
        outputMint: USDC_MINT,
        amount: 1_000_000n,
        slippageBps: 50,
      }),
    ).rejects.toThrow(ProviderError);
  });
});

  it('preserves addressLookupTableAddresses in getSwapInstructions response', async () => {
    const ALT_ADDR = 'ALTarAyy1U1WjTz7NqW5XhQ7GzJvX4JpP4pP4pP4pP4pP';
    const responseWithAlt = {
      ...SAMPLE_RESPONSE,
      addressLookupTableAddresses: [ALT_ADDR],
    };
    const provider = new JupiterSwapProvider({ fetchFn: makeFetch(responseWithAlt) });
    const quote = await provider.getQuote({
      inputMint: SOL_MINT,
      outputMint: USDC_MINT,
      amount: 100_000_000n,
      slippageBps: 50,
    });
    const instructions = await provider.getSwapInstructions({
      quote,
      taker: CUSTOMER,
      destinationTokenAccount: MERCHANT_ATA,
    });
    expect(instructions.addressLookupTableAddresses).toEqual([ALT_ADDR]);
  });

describe('NoopSwapProvider', () => {
  it('always throws', async () => {
    const provider = new NoopSwapProvider();
    await expect(
      provider.getQuote({
        inputMint: SOL_MINT,
        outputMint: USDC_MINT,
        amount: 1n,
        slippageBps: 50,
      }),
    ).rejects.toThrow(/not configured/);
  });
});
import type {
  RawInstruction,
  SwapProvider,
  SwapQuote,
  SwapInstructions,
} from './types.js';
import { UnsupportedPairError } from './types.js';
import { ProviderError } from '../pricing/types.js';

export interface JupiterOptions {
  fetchFn?: typeof fetch;
  baseUrl?: string;
}

const DEFAULT_BASE_URL = 'https://api.jup.ag/swap/v1';


/** AUD-018: Jupiter /quote response shape — replaces `any`. */
interface JupiterQuoteResponse {
  inputMint?: string;
  outputMint?: string;
  inAmount?: string;
  outAmount?: string;
  otherAmountThreshold?: string;
  slippageBps?: number;
  priceImpactPct?: string;
  routePlan?: unknown[];
  error?: string;
}

/** AUD-018: Jupiter /swap-instructions response shape — replaces `any`. */
interface JupiterSwapInstructionsResponse {
  error?: string;
  computeBudgetInstructions?: RawInstruction[];
  setupInstructions?: RawInstruction[];
  swapInstruction?: RawInstruction;
  cleanupInstruction?: RawInstruction | null;
  otherInstructions?: RawInstruction[];
  addressLookupTableAddresses?: string[];
}

export class JupiterSwapProvider implements SwapProvider {
  readonly name = 'jupiter';
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(opts: JupiterOptions = {}) {
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  async getQuote(args: {
    inputMint: string;
    outputMint: string;
    amount: bigint;
    swapMode?: 'ExactIn' | 'ExactOut';
    slippageBps: number;
  }): Promise<SwapQuote> {
    if (args.amount <= 0n) throw new ProviderError('swap amount must be positive', this.name);
    if (args.slippageBps < 0 || args.slippageBps > 10_000) {
      throw new ProviderError(`slippageBps out of range: ${args.slippageBps}`, this.name);
    }

    const swapMode = args.swapMode ?? 'ExactIn';
    const quoteUrl = `${this.baseUrl}/quote?inputMint=${args.inputMint}&outputMint=${args.outputMint}&amount=${args.amount.toString()}&slippageBps=${args.slippageBps}&swapMode=${swapMode}`;
    // AUD-022: bounded timeout so a hung Jupiter endpoint cannot stall
    // quote creation (which is a checkout-flow blocking call).
    const quoteRes = await this.fetchFn(quoteUrl, {
      signal: AbortSignal.timeout(10_000),
    });
    const quoteText = await quoteRes.text();

    if (!quoteRes.ok) {
      if (quoteText.includes('No route') || quoteText.includes('Could not find')) {
        throw new UnsupportedPairError(`Jupiter: ${quoteText}`, this.name);
      }
      throw new ProviderError(`Jupiter quote failed: ${quoteRes.status} ${quoteText}`, this.name);
    }

        let quoteData: JupiterQuoteResponse;
    try {
      quoteData = JSON.parse(quoteText);
    } catch {
      throw new ProviderError(`Jupiter returned invalid JSON: ${quoteText.slice(0, 100)}`, this.name);
    }

    if (quoteData.error) {
      if (quoteData.error.includes('No route') || quoteData.error.includes('Could not find')) {
        throw new UnsupportedPairError(`Jupiter: ${quoteData.error}`, this.name);
      }
      throw new ProviderError(`Jupiter quote error: ${quoteData.error}`, this.name);
    }

    if (
      !quoteData.inputMint ||
      !quoteData.outputMint ||
      !quoteData.inAmount ||
      !quoteData.outAmount ||
      !quoteData.otherAmountThreshold
    ) {
      throw new ProviderError(
        'Jupiter response missing required fields',
        this.name,
      );
    }

    return {
      inputMint: quoteData.inputMint,
      outputMint: quoteData.outputMint,
      inAmount: BigInt(quoteData.inAmount),
      outAmount: BigInt(quoteData.outAmount),
      otherAmountThreshold: BigInt(quoteData.otherAmountThreshold),
      // slippageBps and priceImpactPct are informational; default to safe
      // values when Jupiter omits them rather than rejecting the quote.
      slippageBps: quoteData.slippageBps ?? 50,
      priceImpactPct: quoteData.priceImpactPct ?? '0',
      routePlan: quoteData.routePlan || [],
      // AUD-005: preserve the full response for /swap-instructions.
      rawProviderResponse: quoteData,
    };
  }

  async getSwapInstructions(args: {
    quote: SwapQuote;
    taker: string;
    destinationTokenAccount: string;
  }): Promise<SwapInstructions> {
    // We must reconstruct the raw quote for Jupiter's API
    // AUD-005: use the exact quote response if available. Only reconstruct
    // when the caller passed a synthetic SwapQuote (e.g., unit tests).
    const rawQuote =
      args.quote.rawProviderResponse ??
      {
        inputMint: args.quote.inputMint,
        inAmount: args.quote.inAmount.toString(),
        outputMint: args.quote.outputMint,
        outAmount: args.quote.outAmount.toString(),
        otherAmountThreshold: args.quote.otherAmountThreshold.toString(),
        swapMode: 'ExactOut',
        slippageBps: args.quote.slippageBps,
        priceImpactPct: args.quote.priceImpactPct,
        routePlan: args.quote.routePlan,
      };

    const swapRes = await this.fetchFn(`${this.baseUrl}/swap-instructions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // AUD-022: bounded timeout so a hung Jupiter endpoint cannot stall
      // /prepare indefinitely.
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        quoteResponse: rawQuote,
        userPublicKey: args.taker,
        wrapAndUnwrapSol: true,
        destinationTokenAccount: args.destinationTokenAccount,
        dynamicComputeUnitLimit: true,
      }),
    });

    const swapText = await swapRes.text();
    if (!swapRes.ok) throw new ProviderError(`Jupiter swap-instructions failed: ${swapRes.status} ${swapText}`, this.name);

        let swapData: JupiterSwapInstructionsResponse;
    try {
      swapData = JSON.parse(swapText);
    } catch {
      throw new ProviderError(`Jupiter swap-instructions returned invalid JSON: ${swapText.slice(0, 100)}`, this.name);
    }

    if (swapData.error) throw new ProviderError(`Jupiter swap-instructions error: ${swapData.error}`, this.name);
    if (!swapData.swapInstruction) throw new ProviderError('Jupiter swap-instructions missing swapInstruction', this.name);

    // AUD-003: pass the ALT addresses through to the builder, which fetches
    // their contents via RPC and compresses the message. We no longer
    // populate the useless empty arrays the pre-fix code returned.
    return {
      computeBudgetInstructions: swapData.computeBudgetInstructions || [],
      setupInstructions: swapData.setupInstructions || [],
      swapInstruction: swapData.swapInstruction,
      cleanupInstruction: swapData.cleanupInstruction || null,
      otherInstructions: swapData.otherInstructions || [],
      addressesByLookupTableAddress: {},
      addressLookupTableAddresses: swapData.addressLookupTableAddresses || [],
    };
  }
}
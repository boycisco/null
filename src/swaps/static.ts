import type { SwapProvider, SwapQuote, SwapInstructions } from './types.js';

/**
 * Test-only swap provider. Returns deterministic quotes and instructions
 * suitable for end-to-end tests without hitting Jupiter.
 *
 * AUD-005: getQuote now returns `rawProviderResponse` so the quote's full
 * provider payload is preserved through to /prepare. getSwapInstructions
 * includes the destinationTokenAccount (merchant ATA) in its accounts array
 * so the post-AUD-005 instruction validation in buildSwapTransactionPlan
 * accepts the transaction as safe.
 */
export class StaticSwapProvider implements SwapProvider {
  readonly name = 'static-swap';

  constructor(
    private readonly config: {
      inputMint: string;
      outputMint: string;
      inAmount: bigint;
      outAmount: bigint;
      otherAmountThreshold: bigint;
      slippageBps: number;
    }
  ) {}

  async getQuote(): Promise<SwapQuote> {
    const rawResponse = {
      inputMint: this.config.inputMint,
      outputMint: this.config.outputMint,
      inAmount: this.config.inAmount.toString(),
      outAmount: this.config.outAmount.toString(),
      otherAmountThreshold: this.config.otherAmountThreshold.toString(),
      swapMode: 'ExactOut',
      slippageBps: this.config.slippageBps,
      priceImpactPct: '0',
      routePlan: [],
      addressLookupTableAddresses: [],
    };
    return {
      inputMint: this.config.inputMint,
      outputMint: this.config.outputMint,
      inAmount: this.config.inAmount,
      outAmount: this.config.outAmount,
      otherAmountThreshold: this.config.otherAmountThreshold,
      slippageBps: this.config.slippageBps,
      priceImpactPct: '0',
      routePlan: [],
      rawProviderResponse: rawResponse,
    };
  }

  async getSwapInstructions(args: {
    quote: SwapQuote;
    taker: string;
    destinationTokenAccount: string;
  }): Promise<SwapInstructions> {
    return {
      computeBudgetInstructions: [],
      setupInstructions: [],
      swapInstruction: {
        programId: '11111111111111111111111111111111',
        accounts: [
          { pubkey: args.taker, isWritable: false, isSigner: true },
          {
            pubkey: args.destinationTokenAccount,
            isWritable: true,
            isSigner: false,
          },
        ],
        data: '',
      },
      cleanupInstruction: null,
      otherInstructions: [],
      addressesByLookupTableAddress: {},
      addressLookupTableAddresses: [],
    };
  }
}
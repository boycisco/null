import { ProviderError } from '../pricing/types.js';
import type { SwapProvider, SwapQuote, SwapInstructions } from './types.js';

export class NoopSwapProvider implements SwapProvider {
  readonly name = 'noop';
  
  async getQuote(args: {
    inputMint: string;
    outputMint: string;
    amount: bigint;
    swapMode?: 'ExactIn' | 'ExactOut';
    slippageBps: number;
  }): Promise<SwapQuote> {
    throw new ProviderError(
      `swap provider not configured — inject JupiterSwapProvider in buildApp (requested ${args.inputMint} -> ${args.outputMint})`,
      this.name,
    );
  }

  async getSwapInstructions(_args: {
    quote: SwapQuote;
    taker: string;
    destinationTokenAccount: string;
  }): Promise<SwapInstructions> {
    throw new ProviderError('swap provider not configured', this.name);
  }
}
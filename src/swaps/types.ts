export interface RawInstruction {
  programId: string;
  accounts: Array<{ pubkey: string; isWritable: boolean; isSigner: boolean }>;
  data: string;
}

export interface SwapQuote {
  inputMint: string;
  outputMint: string;
  inAmount: bigint;
  outAmount: bigint;
  otherAmountThreshold: bigint;
  slippageBps: number;
  priceImpactPct: string;
  routePlan: unknown[];
  /**
   * AUD-005: full provider quote response, preserved verbatim. Jupiter's
   * /swap-instructions endpoint requires the exact response from /quote —
   * reconstructing a synthetic object (as the pre-fix code did) drops
   * swapMode, priceImpact, ALT references, and route metadata, causing
   * instruction mismatch or outright rejection.
   *
   * When present, JupiterSwapProvider.getSwapInstructions passes this
   * through directly instead of rebuilding.
   */
  rawProviderResponse?: unknown;
}

export interface SwapInstructions {
  computeBudgetInstructions: RawInstruction[];
  setupInstructions: RawInstruction[];
  swapInstruction: RawInstruction;
  cleanupInstruction: RawInstruction | null;
  otherInstructions: RawInstruction[];
  /**
   * @deprecated Kept for API compatibility. The transaction builder now
   * fetches lookup table contents via RPC instead of relying on the
   * provider to pre-populate this map.
   */
  addressesByLookupTableAddress: Record<string, string[]>;
  /**
   * AUD-003: Addresses of the lookup tables Jupiter used. The transaction
   * builder resolves their actual account lists via RPC and compresses the
   * message before compiling (Solana 1232-byte packet limit).
   */
  addressLookupTableAddresses?: readonly string[];
}

export interface SwapProvider {
  readonly name: string;
  
  getQuote(args: {
    inputMint: string;
    outputMint: string;
    amount: bigint;
    swapMode?: 'ExactIn' | 'ExactOut';
    slippageBps: number;
  }): Promise<SwapQuote>;

  getSwapInstructions(args: {
    quote: SwapQuote;
    taker: string;
    destinationTokenAccount: string;
  }): Promise<SwapInstructions>;
}

export class UnsupportedPairError extends Error {
  constructor(message: string, public readonly provider: string) {
    super(message);
    this.name = 'UnsupportedPairError';
  }
}
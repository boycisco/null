export interface RateResult {
  /** The rate as a decimal string (e.g., "1.0003"). Never a JS number. */
  rate: string;
  /** Provider name (e.g., "coingecko"). */
  provider: string;
  /** Timestamp from the provider indicating when the rate was last updated. */
  providerTimestamp: Date | null;
  /** When our adapter fetched the rate. */
  retrievedAt: Date;
  /** Provider-specific payload for provenance. Never trusted as instructions. */
  metadata: Record<string, unknown>;
}

export interface PriceProvider {
  readonly name: string;
  /**
   * Fetch the price of 1 baseAsset in quoteCurrency.
   *   baseAssetId â€” provider-specific identifier (CoinGecko slug for CoinGecko,
   *                 mint address for adapters that work that way).
   *   quoteCurrency â€” fiat code (e.g., "USD").
   *
   * Returns null when the pair is unavailable but the request succeeded
   * (e.g., unknown pair, zero/negative rate). Throws ProviderError on
   * network, timeout, HTTP error, or malformed response.
   */
  getRate(args: {
    baseAssetId: string;
    quoteCurrency: string;
  }): Promise<RateResult | null>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly provider: string,
    public override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
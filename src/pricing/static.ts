import type { PriceProvider, RateResult } from './types.js';

/**
 * Deterministic provider for tests. Not exported for production use.
 * Keys are "baseAssetId:quoteCurrency".
 */
export class StaticPriceProvider implements PriceProvider {
  readonly name = 'static';
  private readonly rates: Map<string, RateResult>;

  constructor(seed: Record<string, { rate: string; providerTimestamp?: Date }>) {
    this.rates = new Map();
    for (const [key, val] of Object.entries(seed)) {
      this.rates.set(key, {
        rate: val.rate,
        provider: this.name,
        providerTimestamp: val.providerTimestamp ?? new Date(),
        retrievedAt: new Date(),
        metadata: { source: 'static' },
      });
    }
  }

  async getRate(args: {
    baseAssetId: string;
    quoteCurrency: string;
  }): Promise<RateResult | null> {
    return (
      this.rates.get(`${args.baseAssetId}:${args.quoteCurrency}`) ?? null
    );
  }
}
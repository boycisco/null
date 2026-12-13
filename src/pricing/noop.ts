import { ProviderError, type PriceProvider, type RateResult } from './types.js';

/**
 * Deliberately failing provider used as the default in `buildApp`.
 *
 * Production MUST inject a real provider. Tests MUST inject a fake.
 * If a code path reaches this provider, it means the app was misconfigured
 * — throwing is preferable to silently returning null (which would surface
 * as "price unavailable" and confuse the merchant).
 */
export class NoopPriceProvider implements PriceProvider {
  readonly name = 'noop';
  async getRate(): Promise<RateResult | null> {
    throw new ProviderError('price provider not configured', this.name);
  }
}
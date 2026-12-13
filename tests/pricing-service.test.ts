import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { getUsdcTargetForInvoice, USDC_COINGECKO_ID } from '../src/pricing/service.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import type { PriceProvider, RateResult } from '../src/pricing/types.js';
import { ProviderError } from '../src/pricing/types.js';
import type { CurrencyRecord } from '../src/reference/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

const USD: CurrencyRecord = {
  code: 'USD', name: 'US Dollar', symbol: '$', decimals: 2, isEnabled: true,
};
const NGN: CurrencyRecord = {
  code: 'NGN', name: 'Nigerian Naira', symbol: '₦', decimals: 2, isEnabled: true,
};
const JPY: CurrencyRecord = {
  code: 'JPY', name: 'Japanese Yen', symbol: '¥', decimals: 0, isEnabled: true,
};

async function cleanSnapshots(): Promise<void> {
  // Cascade so any quotes rows (which have a RESTRICT FK to pricing_snapshots)
  // left behind by earlier tests don't block the truncate.
  await testSql`TRUNCATE pricing_snapshots CASCADE`;
}

beforeAll(cleanSnapshots);
afterEach(cleanSnapshots);
afterAll(async () => {
  await testSql.end();
});

/** A provider that returns a specific timestamp (or null) for freshness control. */
function providerAt(rate: string, providerTimestamp: Date | null): PriceProvider {
  return {
    name: 'stub',
    async getRate(args): Promise<RateResult> {
      return {
        rate,
        provider: 'stub',
        providerTimestamp,
        retrievedAt: new Date(),
        metadata: { pair: `${args.baseAssetId}:${args.quoteCurrency}` },
      };
    },
  };
}

describe('pricing.service - happy path', () => {
  it('$100 at 1:1 -> 100 USDC raw with fresh snapshot', async () => {
    const provider = providerAt('1', new Date());
    const result = await getUsdcTargetForInvoice({
      amountMinor: 10000n,
      currency: USD,
      provider,
    });
    expect(result.targetRaw).toBe(100_000_000n);
    expect(result.freshnessStatus).toBe('fresh');
    expect(result.snapshot.rate).toBe('1');
    expect(result.snapshot.quoteCurrency).toBe('USD');
    expect(result.snapshot.baseAsset).toBe('USDC');
  });

  it('persists exactly one snapshot per call', async () => {
    const provider = providerAt('1', new Date());
    await getUsdcTargetForInvoice({ amountMinor: 10000n, currency: USD, provider });
    await getUsdcTargetForInvoice({ amountMinor: 50000n, currency: USD, provider });
    const [row] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM pricing_snapshots`;
    expect(row?.count).toBe('2');
  });

  it('NGN invoice at 1600.50 → correct USDC target', async () => {
    const provider = providerAt('1600.50', new Date());
    const result = await getUsdcTargetForInvoice({
      amountMinor: 15_000_000n, // 150,000 NGN
      currency: NGN,
      provider,
    });
    expect(result.targetRaw).toBe(93_720_712n);
  });

  it('JPY (0 decimals) at 150.00 → correct USDC target', async () => {
    const provider = providerAt('150', new Date());
    const result = await getUsdcTargetForInvoice({
      amountMinor: 10_000n,
      currency: JPY,
      provider,
    });
    expect(result.targetRaw).toBe(66_666_666n);
  });
});

describe('pricing.service - rejection paths', () => {
  it('rejects a stale price', async () => {
    const old = new Date(Date.now() - 60 * 60 * 1000); // 1 hour ago
    const provider = providerAt('1', old);
    await expect(
      getUsdcTargetForInvoice({ amountMinor: 10000n, currency: USD, provider }),
    ).rejects.toThrow(/refusing to build/);
  });

  it('rejects a price with no timestamp (unknown freshness)', async () => {
    const provider = providerAt('1', null);
    await expect(
      getUsdcTargetForInvoice({ amountMinor: 10000n, currency: USD, provider }),
    ).rejects.toThrow(/unknown/);
  });

  it('rejects when the provider returns null', async () => {
    const provider = new StaticPriceProvider({});
    await expect(
      getUsdcTargetForInvoice({ amountMinor: 10000n, currency: USD, provider }),
    ).rejects.toThrow(/no rate available/);
  });

  it('propagates provider errors', async () => {
    const provider: PriceProvider = {
      name: 'failing',
      async getRate(): Promise<RateResult> {
        throw new ProviderError('boom', 'failing');
      },
    };
    await expect(
      getUsdcTargetForInvoice({ amountMinor: 10000n, currency: USD, provider }),
    ).rejects.toThrow(/boom/);
  });

  it('rejects a zero-amount invoice before calling the provider', async () => {
    const provider = providerAt('1', new Date());
    await expect(
      getUsdcTargetForInvoice({ amountMinor: 0n, currency: USD, provider }),
    ).rejects.toThrow(/positive/);
  });

  it('does not persist a snapshot when freshness fails', async () => {
    const old = new Date(Date.now() - 60 * 60 * 1000);
    const provider = providerAt('1', old);
    await expect(
      getUsdcTargetForInvoice({ amountMinor: 10000n, currency: USD, provider }),
    ).rejects.toThrow();
    const [row] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM pricing_snapshots`;
    expect(row?.count).toBe('0');
  });
});

describe('pricing.service - provider contract', () => {
  it('requests the USDC slug and the currency code', async () => {
    let observedBase = '';
    let observedQuote = '';
    const provider: PriceProvider = {
      name: 'capture',
      async getRate(args) {
        observedBase = args.baseAssetId;
        observedQuote = args.quoteCurrency;
        return {
          rate: '1',
          provider: 'capture',
          providerTimestamp: new Date(),
          retrievedAt: new Date(),
          metadata: {},
        };
      },
    };
    await getUsdcTargetForInvoice({ amountMinor: 100n, currency: USD, provider });
    expect(observedBase).toBe(USDC_COINGECKO_ID);
    expect(observedQuote).toBe('USD');
  });
});
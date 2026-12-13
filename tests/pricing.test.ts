import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { calculateUsdcTarget, RATE_DECIMALS } from '../src/pricing/calculate.js';
import { CoinGeckoPriceProvider } from '../src/pricing/coingecko.js';
import {
  classifyFreshness,
  getPricingSnapshot,
  persistPricingSnapshot,
} from '../src/pricing/snapshot.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { ProviderError, type RateResult } from '../src/pricing/types.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

beforeAll(async () => {
  // Cascade so any quotes rows (which have a RESTRICT FK to pricing_snapshots)
  // left behind by earlier tests don't block the truncate.
  await testSql`TRUNCATE pricing_snapshots CASCADE`;
});
afterAll(async () => {
  await testSql`TRUNCATE pricing_snapshots CASCADE`;
  await testSql.end();
});

describe('calculate - USDC settlement target', () => {
  it('1:1 rate: $100 -> 100 USDC raw', () => {
    const result = calculateUsdcTarget({
      amountMinor: 10000n,
      currencyDecimals: 2,
      usdcDecimals: 6,
      rate: '1',
    });
    expect(result).toBe(100_000_000n);
  });

  it('USDC worth more ($1.0003): $100 -> 99.97 USDC raw', () => {
    const result = calculateUsdcTarget({
      amountMinor: 10000n,
      currencyDecimals: 2,
      usdcDecimals: 6,
      rate: '1.0003',
    });
    expect(result).toBe(99_970_008n);
  });

  it('USDC worth less ($0.9997): $100 -> 100.03 USDC raw', () => {
    const result = calculateUsdcTarget({
      amountMinor: 10000n,
      currencyDecimals: 2,
      usdcDecimals: 6,
      rate: '0.9997',
    });
    expect(result).toBe(100_030_009n);
  });

  it('NGN: 150,000 NGN at 1600.50 -> ~93.72 USDC', () => {
    const result = calculateUsdcTarget({
      amountMinor: 15_000_000n,
      currencyDecimals: 2,
      usdcDecimals: 6,
      rate: '1600.50',
    });
    expect(result).toBe(93_720_712n);
  });

  it('JPY (0 decimals): 10,000 JPY at 150.00 -> 66.67 USDC', () => {
    const result = calculateUsdcTarget({
      amountMinor: 10_000n,
      currencyDecimals: 0,
      usdcDecimals: 6,
      rate: '150',
    });
    expect(result).toBe(66_666_666n);
  });

  it('smallest USD amount: 1 cent at 1:1 -> 0.01 USDC', () => {
    const result = calculateUsdcTarget({
      amountMinor: 1n,
      currencyDecimals: 2,
      usdcDecimals: 6,
      rate: '1',
    });
    expect(result).toBe(10_000n);
  });

  it('floors rather than ceils', () => {
    // $1.00 at $3/USDC = 0.33333... USDC -> floor 333333
    const result = calculateUsdcTarget({
      amountMinor: 100n,
      currencyDecimals: 2,
      usdcDecimals: 6,
      rate: '3',
    });
    expect(result).toBe(333_333n);
  });

  it('rejects zero amount', () => {
    expect(() =>
      calculateUsdcTarget({ amountMinor: 0n, currencyDecimals: 2, usdcDecimals: 6, rate: '1' }),
    ).toThrow(/positive/);
  });

  it('rejects zero rate', () => {
    expect(() =>
      calculateUsdcTarget({ amountMinor: 100n, currencyDecimals: 2, usdcDecimals: 6, rate: '0' }),
    ).toThrow(/positive/);
  });

  it('rejects negative rate', () => {
    expect(() =>
      calculateUsdcTarget({ amountMinor: 100n, currencyDecimals: 2, usdcDecimals: 6, rate: '-1' }),
    ).toThrow(/positive/);
  });

  it('rejects amount beyond signed i64', () => {
    expect(() =>
      calculateUsdcTarget({
        amountMinor: 1n << 63n,
        currencyDecimals: 2,
        usdcDecimals: 6,
        rate: '1',
      }),
    ).toThrow(/i64/);
  });

  it('rejects result that overflows u64', () => {
    // Huge amount, tiny rate -> overflow
    expect(() =>
      calculateUsdcTarget({
        amountMinor: 10n ** 18n,
        currencyDecimals: 2,
        usdcDecimals: 6,
        rate: '0.000000000001', // 1 base unit at 12 decimals
      }),
    ).toThrow(/u64/);
  });

  it('rejects result that floors to zero', () => {
    // 1 cent at rate 10^15 -> 0 USDC
    expect(() =>
      calculateUsdcTarget({
        amountMinor: 1n,
        currencyDecimals: 2,
        usdcDecimals: 6,
        rate: '1000000000000000',
      }),
    ).toThrow(/zero/);
  });

  it('RATE_DECIMALS is 12 (matches DATABASE.md NUMERIC(30,12))', () => {
    expect(RATE_DECIMALS).toBe(12);
  });
});

describe('coingecko - fetch integration (mocked)', () => {
  function makeFetch(body: unknown, status = 200): typeof fetch {
    return (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
  }

  it('parses a valid response (free endpoint)', async () => {
    const provider = new CoinGeckoPriceProvider({
      fetchFn: makeFetch({
        'usd-coin': { usd: 1.0003, last_updated_at: 1796494000 },
      }),
    });
    const result = await provider.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    expect(result).not.toBeNull();
    expect(result!.rate).toBe('1.0003');
    expect(result!.provider).toBe('coingecko');
    expect(result!.providerTimestamp).not.toBeNull();
    expect(result!.providerTimestamp!.getTime()).toBe(1796494000 * 1000);
    expect(result!.metadata.coingeckoId).toBe('usd-coin');
  });

  it('returns null when the pair is missing', async () => {
    const provider = new CoinGeckoPriceProvider({
      fetchFn: makeFetch({ 'usd-coin': { eur: 0.92 } }),
    });
    const result = await provider.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    expect(result).toBeNull();
  });

  it('returns null when the rate is zero', async () => {
    const provider = new CoinGeckoPriceProvider({
      fetchFn: makeFetch({ 'usd-coin': { usd: 0 } }),
    });
    const result = await provider.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    expect(result).toBeNull();
  });

  it('throws ProviderError on non-200', async () => {
    const provider = new CoinGeckoPriceProvider({
      fetchFn: makeFetch({ error: 'rate limited' }, 429),
    });
    await expect(
      provider.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' }),
    ).rejects.toThrow(ProviderError);
  });

  it('throws ProviderError on network failure', async () => {
    const failingFetch = (async () => {
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;
    const provider = new CoinGeckoPriceProvider({ fetchFn: failingFetch });
    await expect(
      provider.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' }),
    ).rejects.toThrow(/ECONNRESET/);
  });

  it('handles scientific-notation rates via numberToString', async () => {
    // 1e-7 = 0.0000001
    const provider = new CoinGeckoPriceProvider({
      fetchFn: makeFetch({ 'tiny-coin': { usd: 1e-7 } }),
    });
    const result = await provider.getRate({ baseAssetId: 'tiny-coin', quoteCurrency: 'USD' });
    expect(result).not.toBeNull();
    expect(result!.rate).toBe('0.0000001');
    expect(result!.rate).not.toMatch(/e/i);
  });
});

describe('static - test double', () => {
  it('returns configured rates', async () => {
    const provider = new StaticPriceProvider({
      'usd-coin:USD': { rate: '1.0003' },
      'usd-coin:NGN': { rate: '1600.50' },
    });
    const usd = await provider.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    const ngn = await provider.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'NGN' });
    expect(usd?.rate).toBe('1.0003');
    expect(ngn?.rate).toBe('1600.50');
  });

  it('returns null for unknown pairs', async () => {
    const provider = new StaticPriceProvider({});
    expect(
      await provider.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' }),
    ).toBeNull();
  });
});

describe('snapshot - freshness classification', () => {
  function rateResult(providerTimestamp: Date | null): RateResult {
    return {
      rate: '1.0003',
      provider: 'coingecko',
      providerTimestamp,
      retrievedAt: new Date(),
      metadata: {},
    };
  }

  it('classifies recent timestamps as fresh', () => {
    const now = new Date();
    const ts = new Date(now.getTime() - 60_000);
    expect(classifyFreshness(rateResult(ts), now)).toBe('fresh');
  });

  it('classifies old timestamps as stale', () => {
    const now = new Date();
    const ts = new Date(now.getTime() - 600_000);
    expect(classifyFreshness(rateResult(ts), now)).toBe('stale');
  });

  it('classifies null timestamps as unknown', () => {
    expect(classifyFreshness(rateResult(null))).toBe('unknown');
  });
});

describe('snapshot - persistence', () => {
  it('persists and reloads a snapshot', async () => {
    const result: RateResult = {
      rate: '1.0003',
      provider: 'coingecko',
      providerTimestamp: new Date(),
      retrievedAt: new Date(),
      metadata: { coingeckoId: 'usd-coin', rawValue: 1.0003 },
    };
    const snap = await persistPricingSnapshot({
      baseAsset: 'USDC',
      quoteCurrency: 'USD',
      result,
    });
    expect(snap.id).toBeTruthy();
    expect(snap.rate).toBe('1.0003');
    expect(snap.freshnessStatus).toBe('fresh');

    const reloaded = await getPricingSnapshot(snap.id);
    expect(reloaded.rate).toBe('1.0003');
    expect(reloaded.baseAsset).toBe('USDC');
    expect(reloaded.provider).toBe('coingecko');
  });

  it('getPricingSnapshot throws for unknown id', async () => {
    await expect(
      getPricingSnapshot('00000000-0000-0000-0000-000000000000'),
    ).rejects.toThrow(/not found/);
  });
});
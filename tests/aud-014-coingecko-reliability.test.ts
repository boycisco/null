import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { ProviderError } from '../src/pricing/types.js';
import { CoinGeckoPriceProvider } from '../src/pricing/coingecko.js';
import { createInvoice } from '../src/invoices/service.js';
import { createQuote } from '../src/quotes/service.js';
import { StaticSwapProvider } from '../src/swaps/static.js';
import { seedReference } from '../src/reference/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_MINT = 'So11111111111111111111111111111111111111112';

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
}

function makeKp(): { priv: Uint8Array; pubkey: string } {
  const priv = new Uint8Array(randomBytes(32));
  return { priv, pubkey: bs58.encode(ed25519.getPublicKey(priv)) };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
  });
}

/** Mock fetch that returns responses in sequence. Tracks call count. */
function sequentialFetch(responses: Array<Response | Error>): {
  fetchFn: typeof fetch;
  callCount: () => number;
} {
  let i = 0;
  const fn = (async () => {
    const item = responses[Math.min(i, responses.length - 1)]!;
    i++;
    if (item instanceof Error) throw item;
    return item.clone();
  }) as unknown as typeof fetch;
  return { fetchFn: fn, callCount: () => i };
}

// =============================================================================
// Cache behavior
// =============================================================================

describe('AUD-014: CoinGecko cache', () => {
  it('serves repeated calls from cache (fetch called once)', async () => {
    const { fetchFn, callCount } = sequentialFetch([
      jsonResponse({
        'usd-coin': {
          usd: 0.999881,
          last_updated_at: Math.floor(Date.now() / 1000),
        },
      }),
    ]);
    const p = new CoinGeckoPriceProvider({
      apiKey: 'test',
      fetchFn,
      cacheTtlMs: 10_000,
      retryMaxAttempts: 1,
    });

    const first = await p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    const second = await p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });

    expect(first?.rate).toBe('0.999881');
    expect(second?.rate).toBe('0.999881');
    expect(callCount()).toBe(1);
  });

  it('refetches after TTL expiry', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { fetchFn, callCount } = sequentialFetch([
      jsonResponse({ 'usd-coin': { usd: 0.999881, last_updated_at: now } }),
      jsonResponse({ 'usd-coin': { usd: 1.000123, last_updated_at: now } }),
    ]);
    const p = new CoinGeckoPriceProvider({
      apiKey: 'test',
      fetchFn,
      cacheTtlMs: 0, // disable caching explicitly — every call refetches
      retryMaxAttempts: 1,
    });

    const first = await p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    const second = await p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });

    expect(first?.rate).toBe('0.999881');
    expect(second?.rate).toBe('1.000123');
    expect(callCount()).toBe(2);
  });

  it('keys the cache by asset AND currency (no cross-leak)', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { fetchFn, callCount } = sequentialFetch([
      jsonResponse({ 'usd-coin': { usd: 0.999881, ngn: 1600.5, last_updated_at: now } }),
      jsonResponse({ 'usd-coin': { usd: 0.999881, ngn: 1600.5, last_updated_at: now } }),
    ]);
    const p = new CoinGeckoPriceProvider({
      apiKey: 'test',
      fetchFn,
      cacheTtlMs: 10_000,
      retryMaxAttempts: 1,
    });

    const usd = await p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    const ngn = await p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'NGN' });
    const usdAgain = await p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });

    expect(usd?.rate).toBe('0.999881');
    expect(ngn?.rate).toBe('1600.5');
    expect(usdAgain?.rate).toBe('0.999881');
    expect(callCount()).toBe(2); // 2 distinct keys, 1 hit
  });

  it('coalesces concurrent same-key requests into a single fetch', async () => {
    const now = Math.floor(Date.now() / 1000);
    let callCount = 0;
    const fetchFn = (async () => {
      callCount++;
      // Delay so concurrent requests see the in-flight promise.
      await new Promise((r) => setTimeout(r, 20));
      return jsonResponse({
        'usd-coin': { usd: 0.999881, last_updated_at: now },
      });
    }) as unknown as typeof fetch;
    const p = new CoinGeckoPriceProvider({
      apiKey: 'test',
      fetchFn,
      cacheTtlMs: 10_000,
      retryMaxAttempts: 1,
    });

    const [a, b, c] = await Promise.all([
      p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' }),
      p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' }),
      p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' }),
    ]);
    expect(a?.rate).toBe('0.999881');
    expect(b?.rate).toBe('0.999881');
    expect(c?.rate).toBe('0.999881');
    expect(callCount).toBe(1);
  });

  it('does NOT cache null responses (unknown pairs re-fetch)', async () => {
    const { fetchFn, callCount } = sequentialFetch([
      jsonResponse({}),
      jsonResponse({}),
    ]);
    const p = new CoinGeckoPriceProvider({
      apiKey: 'test',
      fetchFn,
      cacheTtlMs: 10_000,
      retryMaxAttempts: 1,
    });

    await p.getRate({ baseAssetId: 'unknown-token', quoteCurrency: 'USD' });
    await p.getRate({ baseAssetId: 'unknown-token', quoteCurrency: 'USD' });
    expect(callCount()).toBe(2);
  });
});

// =============================================================================
// Retry behavior
// =============================================================================

describe('AUD-014: CoinGecko retry', () => {
  it('retries HTTP 429 and succeeds on subsequent attempt', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { fetchFn, callCount } = sequentialFetch([
      jsonResponse({ error: 'rate limited' }, 429, { 'retry-after': '0' }),
      jsonResponse({ 'usd-coin': { usd: 0.999881, last_updated_at: now } }),
    ]);
    const p = new CoinGeckoPriceProvider({
      apiKey: 'test',
      fetchFn,
      cacheTtlMs: 0,
      retryMaxAttempts: 3,
    });
    const result = await p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    expect(result?.rate).toBe('0.999881');
    expect(callCount()).toBe(2);
  });

  it('retries HTTP 500 and succeeds', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { fetchFn, callCount } = sequentialFetch([
      jsonResponse({ error: 'boom' }, 500),
      jsonResponse({ 'usd-coin': { usd: 0.999881, last_updated_at: now } }),
    ]);
    const p = new CoinGeckoPriceProvider({
      apiKey: 'test',
      fetchFn,
      cacheTtlMs: 0,
      retryMaxAttempts: 3,
    });
    const result = await p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    expect(result).not.toBeNull();
    expect(callCount()).toBe(2);
  });

  it('does NOT retry HTTP 400', async () => {
    const { fetchFn, callCount } = sequentialFetch([
      jsonResponse({ error: 'bad request' }, 400),
    ]);
    const p = new CoinGeckoPriceProvider({
      apiKey: 'test',
      fetchFn,
      cacheTtlMs: 0,
      retryMaxAttempts: 3,
    });
    await expect(
      p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' }),
    ).rejects.toThrow(ProviderError);
    expect(callCount()).toBe(1);
  });

  it('retries network errors', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { fetchFn, callCount } = sequentialFetch([
      new TypeError('fetch failed'),
      jsonResponse({ 'usd-coin': { usd: 0.999881, last_updated_at: now } }),
    ]);
    const p = new CoinGeckoPriceProvider({
      apiKey: 'test',
      fetchFn,
      cacheTtlMs: 0,
      retryMaxAttempts: 3,
    });
    const result = await p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' });
    expect(result).not.toBeNull();
    expect(callCount()).toBe(2);
  });

  it('exhausts retries and throws ProviderError', async () => {
    const { fetchFn, callCount } = sequentialFetch([
      jsonResponse({ error: 'down' }, 503),
    ]);
    const p = new CoinGeckoPriceProvider({
      apiKey: 'test',
      fetchFn,
      cacheTtlMs: 0,
      retryMaxAttempts: 3,
      requestDeadlineMs: 5_000,
    });
    await expect(
      p.getRate({ baseAssetId: 'usd-coin', quoteCurrency: 'USD' }),
    ).rejects.toThrow(ProviderError);
    expect(callCount()).toBe(3);
  });
});

// =============================================================================
// Direct USDC + swap independence from CoinGecko (the AUD-014 core)
// =============================================================================

describe('AUD-014: checkout independence from CoinGecko', () => {
  beforeAll(async () => {
    await seedReference();
  });
  afterEach(cleanState);
  afterAll(async () => {
    await testSql.end();
  });

  async function seedMerchantAndInvoice(): Promise<{
    userId: string;
    merchantId: string;
    invoiceId: string;
    usdcTokenId: string;
    solTokenId: string;
    merchantWallet: string;
  }> {
    const kp = makeKp();
    const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${kp.pubkey}, NOW(), true)`;
    const [m] = await testSql<[{ id: string }]>`
      INSERT INTO merchants (user_id, name, default_currency, status)
      VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
    await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${kp.pubkey}, NOW(), true)`;

    // Seed an invoice directly (bypasses createInvoice so we don't need CoinGecko)
    const [inv] = await testSql<[{ id: string }]>`
      INSERT INTO invoices
        (merchant_id, amount_minor, currency_code, settlement_asset,
         settlement_mint, settlement_network, merchant_settlement_wallet,
         settlement_target_raw, status, expires_at)
      VALUES
        (${m!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta',
         ${kp.pubkey}, '100000000', 'open', NOW() + interval '30 min')
      RETURNING id`;

    const [usdc] = await testSql<[{ id: string }]>`
      SELECT id FROM payment_tokens WHERE network='mainnet-beta' AND symbol='USDC' LIMIT 1`;
    const [sol] = await testSql<[{ id: string }]>`
      SELECT id FROM payment_tokens WHERE network='mainnet-beta' AND symbol='SOL' LIMIT 1`;

    return {
      userId: u!.id,
      merchantId: m!.id,
      invoiceId: inv!.id,
      usdcTokenId: usdc!.id,
      solTokenId: sol!.id,
      merchantWallet: kp.pubkey,
    };
  }

  it('Direct USDC quote succeeds while CoinGecko provider is completely down', async () => {
    const { invoiceId, usdcTokenId } = await seedMerchantAndInvoice();

    // Provider that would throw on any call.
    const failingProvider = {
      name: 'coingecko',
      getRate: vi.fn().mockRejectedValue(new ProviderError('CoinGecko outage', 'coingecko')),
    };

    const quote = await createQuote({
      invoiceId,
      paymentTokenId: usdcTokenId,
      provider: failingProvider,
    });

    expect(quote.pricingSnapshotId).toBeNull();
    expect(quote.inputAmountRaw).toBe('100000000');
    expect(quote.minimumOutputRaw).toBe('100000000');
    expect(quote.provider).toBeNull();
    // Critical assertion: the provider was never called.
    expect(failingProvider.getRate).not.toHaveBeenCalled();
  });

  it('Swap (SOL) quote succeeds while CoinGecko provider is completely down', async () => {
    const { invoiceId, solTokenId, merchantWallet } = await seedMerchantAndInvoice();

    const failingProvider = {
      name: 'coingecko',
      getRate: vi.fn().mockRejectedValue(new ProviderError('CoinGecko outage', 'coingecko')),
    };

    const swapProvider = new StaticSwapProvider({
      inputMint: SOL_MINT,
      outputMint: USDC_MINT,
      inAmount: 5_000_000_000n,
      outAmount: 100_000_000n,
      otherAmountThreshold: 100_000_000n,
      slippageBps: 50,
    });

    const quote = await createQuote({
      invoiceId,
      paymentTokenId: solTokenId,
      provider: failingProvider,
      swapProvider,
    });

    expect(quote.pricingSnapshotId).toBeNull();
    expect(quote.inputAmountRaw).toBe('5000000000');
    expect(quote.minimumOutputRaw).toBe('100000000');
    expect(quote.provider).toBe('static-swap');
    expect(quote.providerQuoteJson).not.toBeNull();
    // Critical: no CoinGecko call was made.
    expect(failingProvider.getRate).not.toHaveBeenCalled();
    void merchantWallet;
  });

  it('Invoice creation STILL fails when CoinGecko is down (conversion genuinely required)', async () => {
    const kp = makeKp();
    const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${kp.pubkey}, NOW(), true)`;
    const [m] = await testSql<[{ id: string }]>`
      INSERT INTO merchants (user_id, name, default_currency, status)
      VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
    await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${kp.pubkey}, NOW(), true)`;

    const failingProvider = {
      name: 'coingecko',
      getRate: vi.fn().mockRejectedValue(new ProviderError('CoinGecko outage', 'coingecko')),
    };

    await expect(
      createInvoice({
        userId: u!.id,
        merchantId: m!.id,
        amountMinor: 10000n,
        provider: failingProvider,
      }),
    ).rejects.toThrow(/CoinGecko outage/i);

    // And the provider WAS called — invoice creation depends on the conversion.
    expect(failingProvider.getRate).toHaveBeenCalledTimes(1);

    // No invoice and no pricing snapshot was written.
    const [invCount] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM invoices`;
    expect(invCount!.count).toBe('0');
    const [snapCount] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM pricing_snapshots`;
    expect(snapCount!.count).toBe('0');
  });
});
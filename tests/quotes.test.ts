import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { createInvoice } from '../src/invoices/service.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { createQuote, getQuote, QUOTE_EXPIRY_SECONDS } from '../src/quotes/service.js';
import { createPaymentAttempt, ATTEMPT_STATUS } from '../src/payments/attempts.js';
import { seedReference } from '../src/reference/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

const WALLET_A = 'So11111111111111111111111111111111111111112';
const CUSTOMER_WALLET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const provider = new StaticPriceProvider({
  'usd-coin:USD': { rate: '1' },
  'usd-coin:NGN': { rate: '1600.50' },
});

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
}

async function setupMerchantAndInvoice(
  defaultCurrency = 'USD',
): Promise<{ userId: string; merchantId: string; invoiceId: string }> {
  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${WALLET_A}, NOW(), true)`;
  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', ${defaultCurrency}, 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${WALLET_A}, NOW(), true)`;
  const { invoice } = await createInvoice({
    userId: u!.id,
    merchantId: m!.id,
    amountMinor: 10000n,
    provider,
  });
  return { userId: u!.id, merchantId: m!.id, invoiceId: invoice.id };
}

async function getUsdcTokenId(): Promise<string> {
  const [row] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;
  return row!.id;
}

async function getSolTokenId(): Promise<string> {
  const [row] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'SOL' LIMIT 1`;
  return row!.id;
}

beforeAll(async () => {
  await seedReference();
  await cleanState();
});
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

describe('quotes.create - USDC happy path', () => {
  it('creates a USDC quote where input = expected = minimum = outstanding', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const usdcId = await getUsdcTokenId();
    const q = await createQuote({ invoiceId, paymentTokenId: usdcId, provider });
    expect(q.status).toBe('active');
    expect(q.inputAmountRaw).toBe('100000000');
    expect(q.expectedOutputRaw).toBe('100000000');
    expect(q.minimumOutputRaw).toBe('100000000');
    expect(q.provider).toBeNull();
  });

  it('expires at now + QUOTE_EXPIRY_SECONDS (60 s)', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const usdcId = await getUsdcTokenId();
    const before = Date.now();
    const q = await createQuote({ invoiceId, paymentTokenId: usdcId, provider });
    const after = Date.now();
    const expectedMin = before + QUOTE_EXPIRY_SECONDS * 1000 - 100;
    const expectedMax = after + QUOTE_EXPIRY_SECONDS * 1000 + 100;
    expect(q.expiresAt.getTime()).toBeGreaterThanOrEqual(expectedMin);
    expect(q.expiresAt.getTime()).toBeLessThanOrEqual(expectedMax);
    expect(QUOTE_EXPIRY_SECONDS).toBe(60);
  });

  it('AUD-014: Direct USDC quote does NOT persist a pricing snapshot', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const usdcId = await getUsdcTokenId();
    const q = await createQuote({ invoiceId, paymentTokenId: usdcId, provider });
    // AUD-014: Direct USDC quotes use the outstanding USDC amount as their
    // pricing authority. No CoinGecko call is made, so no pricing snapshot
    // is persisted. Invoice creation still persists snapshots — that is
    // the only place a fiat→USDC conversion actually occurs.
    expect(q.pricingSnapshotId).toBeNull();
  });

  it('getQuote returns the created quote', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const usdcId = await getUsdcTokenId();
    const q = await createQuote({ invoiceId, paymentTokenId: usdcId, provider });
    const loaded = await getQuote(q.id);
    expect(loaded.id).toBe(q.id);
  });
});

describe('quotes.create - rejections', () => {
  it('rejects a non-USDC asset until Phase 9', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const solId = await getSolTokenId();
    await expect(
      createQuote({ invoiceId, paymentTokenId: solId, provider }),
    ).rejects.toThrow(/swap provider not configured/);
  });

  it('rejects an unknown invoice', async () => {
    const usdcId = await getUsdcTokenId();
    await expect(
      createQuote({
        invoiceId: '00000000-0000-0000-0000-000000000000',
        paymentTokenId: usdcId,
        provider,
      }),
    ).rejects.toThrow(/not found/);
  });

  it('rejects an unknown payment token', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    await expect(
      createQuote({
        invoiceId,
        paymentTokenId: '00000000-0000-0000-0000-000000000000',
        provider,
      }),
    ).rejects.toThrow(/not found/);
  });

  it('rejects a cancelled invoice', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    await testSql`UPDATE invoices SET status = 'cancelled' WHERE id = ${invoiceId}`;
    const usdcId = await getUsdcTokenId();
    await expect(
      createQuote({ invoiceId, paymentTokenId: usdcId, provider }),
    ).rejects.toThrow(/cancelled|does not allow/);
  });

  it('rejects an expired invoice', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    await testSql`UPDATE invoices SET expires_at = NOW() - interval '1 minute' WHERE id = ${invoiceId}`;
    const usdcId = await getUsdcTokenId();
    await expect(
      createQuote({ invoiceId, paymentTokenId: usdcId, provider }),
    ).rejects.toThrow(/expired/);
  });

  it('rejects a disabled USDC token', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    await testSql`UPDATE payment_tokens SET is_enabled = false WHERE symbol = 'USDC' AND network = 'mainnet-beta'`;
    const usdcId = await getUsdcTokenId();
    await expect(
      createQuote({ invoiceId, paymentTokenId: usdcId, provider }),
    ).rejects.toThrow(/disabled/);
    await testSql`UPDATE payment_tokens SET is_enabled = true WHERE symbol = 'USDC' AND network = 'mainnet-beta'`;
  });

  it('rejects a token whose network mismatches the invoice', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const [devnetUsdc] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'devnet' AND symbol = 'USDC' LIMIT 1`;
    await expect(
      createQuote({ invoiceId, paymentTokenId: devnetUsdc!.id, provider }),
    ).rejects.toThrow(/network/);
  });
});

describe('quotes.create - ADR-018 active attempt guard', () => {
  it('rejects a second quote after an active attempt exists', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const usdcId = await getUsdcTokenId();
    const q1 = await createQuote({ invoiceId, paymentTokenId: usdcId, provider });
    await createPaymentAttempt({ quoteId: q1.id, customerWallet: CUSTOMER_WALLET });
    await expect(
      createQuote({ invoiceId, paymentTokenId: usdcId, provider }),
    ).rejects.toThrow(/another payment attempt is active/);
  });
});

describe('payment attempts', () => {
  it('creates an attempt with status preparing', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const usdcId = await getUsdcTokenId();
    const q = await createQuote({ invoiceId, paymentTokenId: usdcId, provider });
    const attempt = await createPaymentAttempt({
      quoteId: q.id,
      customerWallet: CUSTOMER_WALLET,
    });
    expect(attempt.status).toBe(ATTEMPT_STATUS.PREPARING);
    expect(attempt.quoteId).toBe(q.id);
    expect(attempt.inputAmountRaw).toBe(q.inputAmountRaw);
    expect(attempt.minimumOutputRaw).toBe(q.minimumOutputRaw);
  });

  it('rejects a second attempt on the same quote (unique index)', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const usdcId = await getUsdcTokenId();
    const q = await createQuote({ invoiceId, paymentTokenId: usdcId, provider });
    await createPaymentAttempt({ quoteId: q.id, customerWallet: CUSTOMER_WALLET });
    await expect(
      createPaymentAttempt({ quoteId: q.id, customerWallet: CUSTOMER_WALLET }),
    ).rejects.toThrow(/active.*invoice|already been used/);
  });

  it('rejects an invalid customer wallet', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const usdcId = await getUsdcTokenId();
    const q = await createQuote({ invoiceId, paymentTokenId: usdcId, provider });
    await expect(
      createPaymentAttempt({ quoteId: q.id, customerWallet: 'not-a-wallet' }),
    ).rejects.toThrow(/invalid Solana/);
  });

  it('rejects an expired quote', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const usdcId = await getUsdcTokenId();
    const q = await createQuote({ invoiceId, paymentTokenId: usdcId, provider });
    await testSql`UPDATE quotes SET expires_at = NOW() - interval '1 second' WHERE id = ${q.id}`;
    await expect(
      createPaymentAttempt({ quoteId: q.id, customerWallet: CUSTOMER_WALLET }),
    ).rejects.toThrow(/expired/);
  });

  it('rejects a non-active quote', async () => {
    const { invoiceId } = await setupMerchantAndInvoice();
    const usdcId = await getUsdcTokenId();
    const q = await createQuote({ invoiceId, paymentTokenId: usdcId, provider });
    await testSql`UPDATE quotes SET status = 'invalidated' WHERE id = ${q.id}`;
    await expect(
      createPaymentAttempt({ quoteId: q.id, customerWallet: CUSTOMER_WALLET }),
    ).rejects.toThrow(/does not allow/);
  });
});
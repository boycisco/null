import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { config } from '../src/config.js';
import {
  cancelInvoice,
  createInvoice,
  getInvoice,
  INVOICE_STATUS,
  listInvoices,
} from '../src/invoices/service.js';
import { DEFAULT_EXPIRY_SECONDS } from '../src/invoices/expiry.js';
import { hashPaymentLinkToken } from '../src/payments/links.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

const WALLET_A = 'So11111111111111111111111111111111111111112';
const WALLET_B = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const provider = new StaticPriceProvider({
  'usd-coin:USD': { rate: '1' },
  'usd-coin:NGN': { rate: '1600.50' },
  'usd-coin:JPY': { rate: '150' },
});

// Provide a provider that returns a stale timestamp.
const staleProvider = new StaticPriceProvider({
  'usd-coin:USD': { rate: '1', providerTimestamp: new Date(Date.now() - 60 * 60 * 1000) },
});

async function cleanState(): Promise<void> {
  // TRUNCATE CASCADE wipes users + everything FK'd to users (merchants,
  // invoices, payment_links). pricing_snapshots is a standalone audit table
  // with no FK to users, so it must be cleared explicitly.
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
}

async function setupActiveMerchant(
  address = WALLET_A,
  defaultCurrency: string | null = 'USD',
): Promise<{ userId: string; merchantId: string }> {
  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${address}, NOW(), true)`;
  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Test Shop', ${defaultCurrency}, 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${address}, NOW(), true)`;
  return { userId: u!.id, merchantId: m!.id };
}

beforeAll(async () => {
  await seedReference();
  await cleanState();
});
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

describe('invoices.create - happy path', () => {
  it('creates an open invoice with matching USDC target and payment link', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { invoice, paymentLinkToken } = await createInvoice({
      userId,
      merchantId,
      amountMinor: 10000n, // $100.00
      provider,
    });
    expect(invoice.status).toBe(INVOICE_STATUS.OPEN);
    expect(invoice.currencyCode).toBe('USD');
    expect(invoice.amountMinor).toBe(10000n);
    expect(invoice.settlementTargetRaw).toBe('100000000'); // 100 USDC raw
    expect(invoice.settlementAsset).toBe('USDC');
    expect(invoice.settlementMint).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    expect(invoice.settlementNetwork).toBe('mainnet-beta');
    expect(paymentLinkToken).toMatch(/^[1-9A-HJ-NP-Za-km-z]+$/);

    const [link] = await testSql<[{ token_hash: string }]>`SELECT token_hash FROM payment_links WHERE invoice_id = ${invoice.id}`;
    expect(link!.token_hash).toBe(hashPaymentLinkToken(paymentLinkToken));
  });

  it('uses merchant default currency when none is provided', async () => {
    const { userId, merchantId } = await setupActiveMerchant(WALLET_A, 'NGN');
    const { invoice } = await createInvoice({
      userId,
      merchantId,
      amountMinor: 15_000_000n, // 150,000 NGN
      provider,
    });
    expect(invoice.currencyCode).toBe('NGN');
    expect(invoice.settlementTargetRaw).toBe('93720712');
  });

  it('honors explicit currency override', async () => {
    const { userId, merchantId } = await setupActiveMerchant(WALLET_A, 'USD');
    const { invoice } = await createInvoice({
      userId,
      merchantId,
      amountMinor: 10_000n, // 10,000 JPY
      currencyCode: 'JPY',
      provider,
    });
    expect(invoice.currencyCode).toBe('JPY');
    expect(invoice.settlementTargetRaw).toBe('66666666');
  });

  it('persists the pricing snapshot', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    await createInvoice({ userId, merchantId, amountMinor: 10000n, provider });
    const [row] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM pricing_snapshots`;
    expect(row!.count).toBe('1');
  });

  it('stores a custom description', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { invoice } = await createInvoice({
      userId,
      merchantId,
      amountMinor: 500n,
      description: 'Coffee',
      provider,
    });
    expect(invoice.description).toBe('Coffee');
  });
});

describe('invoices.create - validation', () => {
  it('rejects a merchant owned by another user', async () => {
    const { merchantId } = await setupActiveMerchant();
    const [otherUser] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    await expect(
      createInvoice({
        userId: otherUser!.id,
        merchantId,
        amountMinor: 100n,
        provider,
      }),
    ).rejects.toThrow(/merchant not found/);
  });

  it('rejects an inactive merchant', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    await testSql`UPDATE merchants SET status = 'pending' WHERE id = ${merchantId}`;
    await expect(
      createInvoice({ userId, merchantId, amountMinor: 100n, provider }),
    ).rejects.toThrow(/not active/);
  });

  it('rejects a merchant with no primary wallet', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    await testSql`UPDATE merchant_wallets SET is_primary = false WHERE merchant_id = ${merchantId}`;
    await expect(
      createInvoice({ userId, merchantId, amountMinor: 100n, provider }),
    ).rejects.toThrow(/no primary settlement wallet/);
  });

  it('rejects when merchant has no default currency and none specified', async () => {
    const { userId, merchantId } = await setupActiveMerchant(WALLET_A, null);
    await expect(
      createInvoice({ userId, merchantId, amountMinor: 100n, provider }),
    ).rejects.toThrow(/currencyCode is required/);
  });

  it('rejects a disabled currency', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    await testSql`UPDATE fiat_currencies SET is_enabled = false WHERE code = 'EUR'`;
    await expect(
      createInvoice({
        userId,
        merchantId,
        amountMinor: 100n,
        currencyCode: 'EUR',
        provider,
      }),
    ).rejects.toThrow(/disabled/);
    await testSql`UPDATE fiat_currencies SET is_enabled = true WHERE code = 'EUR'`;
  });

  it('rejects zero amount', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    await expect(
      createInvoice({ userId, merchantId, amountMinor: 0n, provider }),
    ).rejects.toThrow(/positive/);
  });

  it('rejects expiry below minimum', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    await expect(
      createInvoice({
        userId,
        merchantId,
        amountMinor: 100n,
        expirySeconds: 60,
        provider,
      }),
    ).rejects.toThrow(/below minimum/);
  });

  it('rejects expiry above maximum', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    await expect(
      createInvoice({
        userId,
        merchantId,
        amountMinor: 100n,
        expirySeconds: 30 * 24 * 60 * 60,
        provider,
      }),
    ).rejects.toThrow(/above maximum/);
  });

  it('rejects a stale price and persists no snapshot', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    await expect(
      createInvoice({
        userId,
        merchantId,
        amountMinor: 100n,
        provider: staleProvider,
      }),
    ).rejects.toThrow(/stale/);
    const [row] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM pricing_snapshots`;
    expect(row!.count).toBe('0');
  });
});

describe('invoices.create - expiry defaults', () => {
  it('uses 30-min default expiry', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const before = Date.now();
    const { invoice } = await createInvoice({
      userId,
      merchantId,
      amountMinor: 100n,
      provider,
    });
    const after = Date.now();
    const expiryMs = invoice.expiresAt.getTime();
    expect(expiryMs).toBeGreaterThanOrEqual(before + DEFAULT_EXPIRY_SECONDS * 1000 - 100);
    expect(expiryMs).toBeLessThanOrEqual(after + DEFAULT_EXPIRY_SECONDS * 1000 + 100);
  });
});

describe('invoices.get / list / cancel', () => {
  it('getInvoice returns for owner', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { invoice } = await createInvoice({ userId, merchantId, amountMinor: 100n, provider });
    const got = await getInvoice({ userId, invoiceId: invoice.id });
    expect(got.id).toBe(invoice.id);
  });

  it('getInvoice rejects non-owner', async () => {
    const { merchantId } = await setupActiveMerchant();
    const { invoice } = await createInvoice({
      userId: (await testSql<[{ id: string }]>`SELECT user_id AS id FROM merchants WHERE id = ${merchantId}`)[0]!.id,
      merchantId,
      amountMinor: 100n,
      provider,
    });
    const [other] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    await expect(
      getInvoice({ userId: other!.id, invoiceId: invoice.id }),
    ).rejects.toThrow(/not found/);
  });

  it('listInvoices returns only the requesting user invoices', async () => {
    const a = await setupActiveMerchant(WALLET_A);
    const b = await setupActiveMerchant(WALLET_B);
    await createInvoice({ userId: a.userId, merchantId: a.merchantId, amountMinor: 100n, provider });
    await createInvoice({ userId: b.userId, merchantId: b.merchantId, amountMinor: 200n, provider });
    const listA = await listInvoices({ userId: a.userId });
    expect(listA).toHaveLength(1);
    expect(listA[0]!.merchantId).toBe(a.merchantId);
  });

  it('listInvoices filters by merchantId', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    await createInvoice({ userId, merchantId, amountMinor: 100n, provider });
    await createInvoice({ userId, merchantId, amountMinor: 200n, provider });
    const list = await listInvoices({ userId, merchantId });
    expect(list).toHaveLength(2);
  });

  it('cancelInvoice sets status and is idempotent', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { invoice } = await createInvoice({ userId, merchantId, amountMinor: 100n, provider });
    const cancelled = await cancelInvoice({ userId, invoiceId: invoice.id });
    expect(cancelled.status).toBe(INVOICE_STATUS.CANCELLED);
    const again = await cancelInvoice({ userId, invoiceId: invoice.id });
    expect(again.status).toBe(INVOICE_STATUS.CANCELLED);
  });

  it('cancelInvoice rejects paid invoices', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { invoice } = await createInvoice({ userId, merchantId, amountMinor: 100n, provider });
    await testSql`UPDATE invoices SET status = 'paid' WHERE id = ${invoice.id}`;
    await expect(
      cancelInvoice({ userId, invoiceId: invoice.id }),
    ).rejects.toThrow(/paid/);
  });
});
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import postgres from 'postgres';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createInvoice } from '../src/invoices/service.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

const WALLET_A = 'So11111111111111111111111111111111111111112';

const provider = new StaticPriceProvider({
  'usd-coin:USD': { rate: '1' },
  'usd-coin:NGN': { rate: '1600.50' },
  'usd-coin:JPY': { rate: '150' },
});

let app: FastifyInstance;

async function cleanState(): Promise<void> {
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
  app = await buildApp({ logLevel: 'silent' });
});
afterEach(cleanState);
afterAll(async () => {
  await app.close();
  await testSql.end();
});

describe('checkout - happy path', () => {
  it('returns the checkout payload for an open invoice', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { invoice, paymentLinkToken } = await createInvoice({
      userId, merchantId, amountMinor: 10000n, provider,
    });
    const res = await app.inject({
      method: 'GET',
      url: `/pay/${paymentLinkToken}`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('open');
    expect(body.isExpired).toBe(false);
    expect(body.amountMinor).toBe('10000');
    expect(body.amountDisplay).toBe('100.00');
    expect(body.currencyCode).toBe('USD');
    expect(body.currencySymbol).toBe('$');
    expect(body.settlementAsset).toBe('USDC');
    expect(body.settlementTargetRaw).toBe('100000000');
    expect(body.settlementTargetDisplay).toBe('100');
    expect(body.network).toBe('mainnet-beta');
    expect(body.merchantName).toBe('Test Shop');
    expect(body.description).toBeNull();
    expect(body.availableTokens.length).toBeGreaterThan(0);

    // No internal IDs leaked
    expect(body.invoiceId).toBeUndefined();
    expect(body.merchantId).toBeUndefined();
    // Public id is the payment link, not the invoice
    expect(body.invoicePublicId).not.toBe(invoice.id);
  });

  it('includes description when set', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { paymentLinkToken } = await createInvoice({
      userId, merchantId, amountMinor: 500n, description: 'Coffee', provider,
    });
    const res = await app.inject({ method: 'GET', url: `/pay/${paymentLinkToken}` });
    expect(res.json().description).toBe('Coffee');
  });

  it('lists only enabled tokens on the invoice network', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { paymentLinkToken } = await createInvoice({
      userId, merchantId, amountMinor: 100n, provider,
    });
    const body = (await app.inject({ method: 'GET', url: `/pay/${paymentLinkToken}` })).json();
    const symbols = body.availableTokens.map((t: { symbol: string }) => t.symbol).sort();
    expect(symbols).toEqual(['SOL', 'USDC']);
  });

  it('formats JPY amount without decimals', async () => {
    const { userId, merchantId } = await setupActiveMerchant(WALLET_A, 'JPY');
    const { paymentLinkToken } = await createInvoice({
      userId, merchantId, amountMinor: 10000n, provider,
    });
    const body = (await app.inject({ method: 'GET', url: `/pay/${paymentLinkToken}` })).json();
    expect(body.amountDisplay).toBe('10000');
    expect(body.currencySymbol).toBe('¥');
  });

  it('formats NGN amount with decimals', async () => {
    const { userId, merchantId } = await setupActiveMerchant(WALLET_A, 'NGN');
    const { paymentLinkToken } = await createInvoice({
      userId, merchantId, amountMinor: 15_000_000n, provider,
    });
    const body = (await app.inject({ method: 'GET', url: `/pay/${paymentLinkToken}` })).json();
    expect(body.amountDisplay).toBe('150000.00');
    expect(body.currencyCode).toBe('NGN');
  });
});

describe('checkout - 404', () => {
  it('returns 404 for an unknown token', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/pay/ThisTokenDoesNotExistAtAllButIsLongEnough12345',
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('returns 404 for a revoked link', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { paymentLinkToken } = await createInvoice({
      userId, merchantId, amountMinor: 100n, provider,
    });
    await testSql`UPDATE payment_links SET revoked_at = NOW()`;
    const res = await app.inject({ method: 'GET', url: `/pay/${paymentLinkToken}` });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 for a malformed token', async () => {
    const res = await app.inject({ method: 'GET', url: '/pay/short' });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 for a token with disallowed characters', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/pay/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA!',
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('checkout - 410 (gone)', () => {
  it('returns 410 for a time-expired invoice', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { paymentLinkToken } = await createInvoice({
      userId, merchantId, amountMinor: 100n, provider,
    });
    await testSql`UPDATE invoices SET expires_at = NOW() - interval '1 minute'`;
    const res = await app.inject({ method: 'GET', url: `/pay/${paymentLinkToken}` });
    expect(res.statusCode).toBe(410);
    expect(res.json().status).toBe('expired');
    expect(res.json().isExpired).toBe(true);
  });

  it('returns 410 for a cancelled invoice', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { paymentLinkToken } = await createInvoice({
      userId, merchantId, amountMinor: 100n, provider,
    });
    await testSql`UPDATE invoices SET status = 'cancelled'`;
    const res = await app.inject({ method: 'GET', url: `/pay/${paymentLinkToken}` });
    expect(res.statusCode).toBe(410);
    expect(res.json().status).toBe('cancelled');
  });
});

describe('checkout - paid invoices', () => {
  it('returns 200 with status=paid for a paid invoice', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { paymentLinkToken } = await createInvoice({
      userId, merchantId, amountMinor: 100n, provider,
    });
    await testSql`UPDATE invoices SET status = 'paid'`;
    const res = await app.inject({ method: 'GET', url: `/pay/${paymentLinkToken}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('paid');
    expect(res.json().isExpired).toBe(false);
  });

  it('returns 200 with status=partially_paid for a partially paid invoice', async () => {
    const { userId, merchantId } = await setupActiveMerchant();
    const { paymentLinkToken } = await createInvoice({
      userId, merchantId, amountMinor: 100n, provider,
    });
    await testSql`UPDATE invoices SET status = 'partially_paid'`;
    const res = await app.inject({ method: 'GET', url: `/pay/${paymentLinkToken}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('partially_paid');
  });
});
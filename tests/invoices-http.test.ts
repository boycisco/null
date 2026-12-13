import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const TEST_BASE_URL = 'http://test.local';

const provider = new StaticPriceProvider({
  'usd-coin:USD': { rate: '1' },
  'usd-coin:NGN': { rate: '1600.50' },
  'usd-coin:JPY': { rate: '150' },
});

let app: FastifyInstance;

function makeKeypair(seed: number) {
  const priv = new Uint8Array(32).fill(seed);
  const pub = ed25519.getPublicKey(priv);
  const address = bs58.encode(pub);
  const sign = (message: string) =>
    bs58.encode(ed25519.sign(new TextEncoder().encode(message), priv));
  return { address, sign };
}

async function loginAs(address: string, sign: (m: string) => string): Promise<string> {
  const challenge = await app.inject({
    method: 'POST',
    url: '/auth/challenge',
    payload: { address, network: 'mainnet-beta' },
  });
  expect(challenge.statusCode).toBe(200);
  const { message, nonce } = challenge.json();
  const verify = await app.inject({
    method: 'POST',
    url: '/auth/verify',
    payload: {
      address,
      network: 'mainnet-beta',
      nonce,
      signatureBase58: sign(message),
    },
  });
  expect(verify.statusCode).toBe(200);
  return verify.json().sessionToken;
}

async function setupActiveMerchant(
  address: string,
  sign: (m: string) => string,
  defaultCurrency = 'USD',
): Promise<{ userId: string; merchantId: string; token: string }> {
  const token = await loginAs(address, sign);
  // Login flow created the user + verified wallet. Grab the user_id.
  const [w] = await testSql<[{ user_id: string }]>`SELECT user_id FROM user_wallets WHERE address = ${address} AND network = 'mainnet-beta' LIMIT 1`;
  const userId = w!.user_id;
  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${userId}, 'Test Shop', ${defaultCurrency}, 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${address}, NOW(), true)`;
  return { userId, merchantId: m!.id, token };
}

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
}

beforeAll(async () => {
  await seedReference();
  await cleanState();
  app = await buildApp({
    logLevel: 'silent',
    provider,
    checkoutBaseUrl: TEST_BASE_URL,
  });
});
afterEach(cleanState);
afterAll(async () => {
  await app.close();
  await testSql.end();
});

describe('invoices http - create', () => {
  it('creates an invoice and returns checkoutUrl', async () => {
    const kp = makeKeypair(1);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign);
    const res = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { authorization: `Bearer ${token}` },
      payload: { merchantId, amountMinor: '10000' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.id).toBeTruthy();
    expect(body.status).toBe('open');
    expect(body.amountMinor).toBe('10000');
    expect(body.currencyCode).toBe('USD');
    expect(body.settlementTargetRaw).toBe('100000000');
    expect(body.paymentLinkToken).toBeTruthy();
    expect(body.checkoutUrl).toBe(`${TEST_BASE_URL}/pay/${body.paymentLinkToken}`);
  });

  it('accepts amountMinor as an integer number', async () => {
    const kp = makeKeypair(2);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign);
    const res = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { authorization: `Bearer ${token}` },
      payload: { merchantId, amountMinor: 500 },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().amountMinor).toBe('500');
  });

  it('accepts an explicit currencyCode overriding the merchant default', async () => {
    const kp = makeKeypair(3);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign, 'USD');
    const res = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { authorization: `Bearer ${token}` },
      payload: { merchantId, amountMinor: '10000', currencyCode: 'jpy' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().currencyCode).toBe('JPY');
  });

  it('accepts a description', async () => {
    const kp = makeKeypair(4);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign);
    const res = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { authorization: `Bearer ${token}` },
      payload: { merchantId, amountMinor: '100', description: 'Coffee' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().description).toBe('Coffee');
  });

  it('rejects without auth', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/invoices',
      payload: { merchantId: '00000000-0000-0000-0000-000000000000', amountMinor: '100' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects missing amountMinor', async () => {
    const kp = makeKeypair(5);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign);
    const res = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { authorization: `Bearer ${token}` },
      payload: { merchantId },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a negative amountMinor', async () => {
    const kp = makeKeypair(6);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign);
    const res = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { authorization: `Bearer ${token}` },
      payload: { merchantId, amountMinor: -1 },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects another user merchant', async () => {
    const owner = makeKeypair(7);
    const outsider = makeKeypair(8);
    const { merchantId } = await setupActiveMerchant(owner.address, owner.sign);
    const outsiderToken = await loginAs(outsider.address, outsider.sign);
    const res = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { authorization: `Bearer ${outsiderToken}` },
      payload: { merchantId, amountMinor: '100' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('rejects a pending merchant', async () => {
    const kp = makeKeypair(9);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign);
    await testSql`UPDATE merchants SET status = 'pending' WHERE id = ${merchantId}`;
    const res = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { authorization: `Bearer ${token}` },
      payload: { merchantId, amountMinor: '100' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('MERCHANT_INACTIVE');
  });
});

describe('invoices http - list', () => {
  it('lists only the requesting user invoices', async () => {
    const a = makeKeypair(10);
    const b = makeKeypair(11);
    const { merchantId: ma, token: ta } = await setupActiveMerchant(a.address, a.sign);
    const { merchantId: mb, token: tb } = await setupActiveMerchant(b.address, b.sign);
    await app.inject({ method: 'POST', url: '/invoices', headers: { authorization: `Bearer ${ta}` }, payload: { merchantId: ma, amountMinor: '100' } });
    await app.inject({ method: 'POST', url: '/invoices', headers: { authorization: `Bearer ${tb}` }, payload: { merchantId: mb, amountMinor: '200' } });
    const res = await app.inject({ method: 'GET', url: '/invoices', headers: { authorization: `Bearer ${ta}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json().invoices).toHaveLength(1);
  });

  it('filters by merchantId', async () => {
    const kp = makeKeypair(12);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign);
    await app.inject({ method: 'POST', url: '/invoices', headers: { authorization: `Bearer ${token}` }, payload: { merchantId, amountMinor: '100' } });
    await app.inject({ method: 'POST', url: '/invoices', headers: { authorization: `Bearer ${token}` }, payload: { merchantId, amountMinor: '200' } });
    const res = await app.inject({ method: 'GET', url: `/invoices?merchantId=${merchantId}`, headers: { authorization: `Bearer ${token}` } });
    expect(res.json().invoices).toHaveLength(2);
  });
});

describe('invoices http - get / cancel', () => {
  it('GET /invoices/:id returns the invoice for the owner', async () => {
    const kp = makeKeypair(13);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign);
    const created = (await app.inject({ method: 'POST', url: '/invoices', headers: { authorization: `Bearer ${token}` }, payload: { merchantId, amountMinor: '100' } })).json();
    const res = await app.inject({ method: 'GET', url: `/invoices/${created.id}`, headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(created.id);
  });

  it('GET /invoices/:id returns 404 for other users', async () => {
    const owner = makeKeypair(14);
    const outsider = makeKeypair(15);
    const { merchantId, token } = await setupActiveMerchant(owner.address, owner.sign);
    const created = (await app.inject({ method: 'POST', url: '/invoices', headers: { authorization: `Bearer ${token}` }, payload: { merchantId, amountMinor: '100' } })).json();
    const outsiderToken = await loginAs(outsider.address, outsider.sign);
    const res = await app.inject({ method: 'GET', url: `/invoices/${created.id}`, headers: { authorization: `Bearer ${outsiderToken}` } });
    expect(res.statusCode).toBe(404);
  });

  it('POST /invoices/:id/cancel sets cancelled', async () => {
    const kp = makeKeypair(16);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign);
    const created = (await app.inject({ method: 'POST', url: '/invoices', headers: { authorization: `Bearer ${token}` }, payload: { merchantId, amountMinor: '100' } })).json();
    const res = await app.inject({ method: 'POST', url: `/invoices/${created.id}/cancel`, headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('cancelled');
  });

  it('POST /invoices/:id/cancel returns 409 for a paid invoice', async () => {
    const kp = makeKeypair(17);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign);
    const created = (await app.inject({ method: 'POST', url: '/invoices', headers: { authorization: `Bearer ${token}` }, payload: { merchantId, amountMinor: '100' } })).json();
    await testSql`UPDATE invoices SET status = 'paid' WHERE id = ${created.id}`;
    const res = await app.inject({ method: 'POST', url: `/invoices/${created.id}/cancel`, headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(409);
  });
});

describe('invoices http - end-to-end', () => {
  it('create -> checkout -> cancel -> checkout 410', async () => {
    const kp = makeKeypair(18);
    const { merchantId, token } = await setupActiveMerchant(kp.address, kp.sign);
    const created = (await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { authorization: `Bearer ${token}` },
      payload: { merchantId, amountMinor: '100' },
    })).json();

    // Public checkout works
    const checkout1 = await app.inject({ method: 'GET', url: `/pay/${created.paymentLinkToken}` });
    expect(checkout1.statusCode).toBe(200);
    expect(checkout1.json().status).toBe('open');

    // Cancel via merchant endpoint
    const cancel = await app.inject({
      method: 'POST',
      url: `/invoices/${created.id}/cancel`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(cancel.statusCode).toBe(200);

    // AUD-006: cancelling revokes the payment link, so it no longer resolves.
    // 404 is correct — a revoked link reveals nothing about invoice state
    // (cancelled vs. never existed) which is the intended security behavior.
    const checkout2 = await app.inject({ method: 'GET', url: `/pay/${created.paymentLinkToken}` });
    expect(checkout2.statusCode).toBe(404);
    expect(checkout2.json().error.code).toBe('NOT_FOUND');
  });
});
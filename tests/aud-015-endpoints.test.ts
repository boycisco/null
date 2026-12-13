import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createInvoice } from '../src/invoices/service.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
}

let seed = 100;
function makeKp(): { priv: Uint8Array; pubkey: string } {
  seed++;
  const priv = new Uint8Array(32).fill(seed);
  return { priv, pubkey: bs58.encode(ed25519.getPublicKey(priv)) };
}

function makeSigner(kp: { priv: Uint8Array; pubkey: string }): {
  pubkey: string;
  sign: (m: string) => string;
} {
  return {
    pubkey: kp.pubkey,
    sign: (m: string) =>
      bs58.encode(ed25519.sign(new TextEncoder().encode(m), kp.priv)),
  };
}

async function walletAuth(kp: {
  pubkey: string;
  sign: (m: string) => string;
}): Promise<{ sessionToken: string; userId: string }> {
  const challenge = await app.inject({
    method: 'POST',
    url: '/auth/challenge',
    payload: { address: kp.pubkey, network: 'mainnet-beta' },
  });
  const { message, nonce } = challenge.json();
  const verify = await app.inject({
    method: 'POST',
    url: '/auth/verify',
    payload: {
      address: kp.pubkey,
      network: 'mainnet-beta',
      nonce,
      signatureBase58: kp.sign(message),
    },
  });
  return {
    sessionToken: verify.json().sessionToken,
    userId: verify.json().userId,
  };
}

interface SeededMerchant {
  sessionToken: string;
  userId: string;
  merchantId: string;
  merchantWallet: string;
}

async function setupMerchant(): Promise<SeededMerchant> {
  const kp = makeKp();
  const signer = makeSigner(kp);
  const { sessionToken, userId } = await walletAuth(signer);
  const createMerchant = await app.inject({
    method: 'POST',
    url: '/merchants',
    headers: { authorization: `Bearer ${sessionToken}` },
    payload: { name: `Shop ${seed}`, defaultCurrency: 'USD' },
  });
  const merchant = createMerchant.json();
  await app.inject({
    method: 'POST',
    url: `/merchants/${merchant.id}/settlement-wallets`,
    headers: { authorization: `Bearer ${sessionToken}` },
    payload: { address: kp.pubkey, network: 'mainnet-beta' },
  });
  await app.inject({
    method: 'PATCH',
    url: `/merchants/${merchant.id}`,
    headers: { authorization: `Bearer ${sessionToken}` },
    payload: { status: 'active' },
  });
  return {
    sessionToken,
    userId,
    merchantId: merchant.id,
    merchantWallet: kp.pubkey,
  };
}

async function seedSettlementFor(
  m: SeededMerchant,
  amountRaw: bigint,
): Promise<{ settlementId: string }> {
  const { invoice } = await createInvoice({
    userId: m.userId,
    merchantId: m.merchantId,
    amountMinor: 10000n,
    provider,
  });
  const [snap] = await testSql<[{ id: string }]>`
    INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
    VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id
  `;
  const [tok] = await testSql<[{ id: string }]>`
    SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1
  `;
  const [q] = await testSql<[{ id: string }]>`
    INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
    VALUES (${invoice.id}, ${tok!.id}, ${snap!.id}, '100000000', '100000000', '100000000', 'consumed', NOW() - interval '1 hour')
    RETURNING id
  `;
  const customerKp = makeKp();
  const [att] = await testSql<[{ id: string }]>`
    INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status)
    VALUES (${invoice.id}, ${q!.id}, ${customerKp.pubkey}, ${tok!.id}, '100000000', '100000000', 'succeeded')
    RETURNING id
  `;
  const [tx] = await testSql<[{ id: string }]>`
    INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at, finalized_at)
    VALUES (${att!.id}, 'mainnet-beta', ${'settle-' + bs58.encode(randomBytes(16))}, 'payment', 'finalized', NOW(), NOW())
    RETURNING id
  `;
  const [s] = await testSql<[{ id: string }]>`
    INSERT INTO settlements (invoice_id, payment_attempt_id, transaction_id, merchant_wallet, network, settlement_mint, amount_raw, outstanding_before_raw, surplus_raw, status, verified_at)
    VALUES (${invoice.id}, ${att!.id}, ${tx!.id}, ${m.merchantWallet}, 'mainnet-beta', ${USDC_MINT}, ${amountRaw.toString()}, '100000000', '0', 'verified', NOW())
    RETURNING id
  `;
  return { settlementId: s!.id };
}

beforeAll(async () => {
  await seedReference();
  await cleanState();
  app = await buildApp({
    logLevel: 'silent',
    provider,
    rpc: new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    }),
    enableLiveSubmission: false,
  });
});
afterEach(cleanState);
afterAll(async () => {
  await app.close();
  await testSql.end();
});

describe('AUD-015: GET /currencies', () => {
  it('returns enabled currencies without auth', async () => {
    const res = await app.inject({ method: 'GET', url: '/currencies' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.currencies)).toBe(true);
    expect(body.currencies.length).toBeGreaterThan(0);
    const usd = body.currencies.find(
      (c: { code: string }) => c.code === 'USD',
    );
    expect(usd).toBeDefined();
    expect(usd.symbol).toBe('$');
  });
});

describe('AUD-015: GET /tokens', () => {
  it('returns enabled tokens without auth', async () => {
    const res = await app.inject({ method: 'GET', url: '/tokens' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.tokens)).toBe(true);
    const usdc = body.tokens.find(
      (t: { symbol: string }) => t.symbol === 'USDC',
    );
    expect(usdc).toBeDefined();
    expect(usdc.isStablecoin).toBe(true);
  });

  it('filters by network', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/tokens?network=mainnet-beta',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    for (const t of body.tokens) {
      expect(t.network).toBe('mainnet-beta');
    }
  });

  it('rejects unknown network', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/tokens?network=testnet',
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('AUD-015: GET /settlements', () => {
  it('requires authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/settlements' });
    expect(res.statusCode).toBe(401);
  });

  it('returns only settlements for the requesting merchant', async () => {
    const m1 = await setupMerchant();
    const m2 = await setupMerchant();
    const { settlementId: s1 } = await seedSettlementFor(m1, 100_000_000n);
    await seedSettlementFor(m2, 50_000_000n);

    const res = await app.inject({
      method: 'GET',
      url: '/settlements',
      headers: { authorization: `Bearer ${m1.sessionToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.settlements).toHaveLength(1);
    expect(body.settlements[0].id).toBe(s1);
    expect(body.settlements[0].merchantWallet).toBe(m1.merchantWallet);
  });

  it('returns 0 settlements when no settlements exist', async () => {
    const m = await setupMerchant();
    const res = await app.inject({
      method: 'GET',
      url: '/settlements',
      headers: { authorization: `Bearer ${m.sessionToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().settlements).toEqual([]);
  });

  it('respects limit and offset', async () => {
    const m = await setupMerchant();
    await seedSettlementFor(m, 1_000_000n);
    await seedSettlementFor(m, 2_000_000n);
    await seedSettlementFor(m, 3_000_000n);

    const limited = await app.inject({
      method: 'GET',
      url: '/settlements?limit=1&offset=0',
      headers: { authorization: `Bearer ${m.sessionToken}` },
    });
    expect(limited.json().settlements).toHaveLength(1);

    const offset = await app.inject({
      method: 'GET',
      url: '/settlements?limit=2&offset=1',
      headers: { authorization: `Bearer ${m.sessionToken}` },
    });
    expect(offset.json().settlements).toHaveLength(2);
  });
});
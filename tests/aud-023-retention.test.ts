import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { expireStaleOnce } from '../src/workers/expiry.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;
let seed = 100;

function makeKp(): {
  priv: Uint8Array;
  pubkey: string;
  sign: (m: string) => string;
} {
  seed++;
  const priv = new Uint8Array(32).fill(seed);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  return {
    priv,
    pubkey,
    sign: (m: string) =>
      bs58.encode(ed25519.sign(new TextEncoder().encode(m), priv)),
  };
}

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots, outbox_events CASCADE`;
}

async function walletAuth(kp: {
  pubkey: string;
  sign: (m: string) => string;
}): Promise<string> {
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
  return verify.json().sessionToken;
}

/**
 * Seed a merchant + invoice without going through the API — we just need
 * an invoice_id and pricing_snapshot_id to attach quotes to.
 */
async function seedInvoice(): Promise<{
  invoiceId: string;
  merchantId: string;
  pricingSnapshotId: string;
  tokenId: string;
}> {
  const kp = makeKp();
  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${kp.pubkey}, NOW(), true)`;
  const [m] = await testSql<[{ id: string }]>`
    INSERT INTO merchants (user_id, name, default_currency, status)
    VALUES (${u!.id}, ${'Shop ' + seed}, 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${kp.pubkey}, NOW(), true)`;
  const [inv] = await testSql<[{ id: string }]>`
    INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, merchant_settlement_wallet, settlement_target_raw, status, expires_at)
    VALUES (${m!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', ${kp.pubkey}, '100000000', 'open', NOW() + interval '30 min')
    RETURNING id`;
  const [snap] = await testSql<[{ id: string }]>`
    INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
    VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id`;
  const [tok] = await testSql<[{ id: string }]>`
    SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;
  return {
    invoiceId: inv!.id,
    merchantId: m!.id,
    pricingSnapshotId: snap!.id,
    tokenId: tok!.id,
  };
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
    enableRateLimit: false,
  });
});
afterEach(cleanState);
afterAll(async () => {
  await app.close();
  await testSql.end();
});

describe('AUD-023: quote expiry in worker', () => {
  it('expires active quotes past their expires_at', async () => {
    const { invoiceId, pricingSnapshotId, tokenId } = await seedInvoice();
    const [q] = await testSql<[{ id: string }]>`
      INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
      VALUES (${invoiceId}, ${tokenId}, ${pricingSnapshotId}, '100000000', '100000000', '100000000', 'active', NOW() - interval '5 minutes')
      RETURNING id`;

    const result = await expireStaleOnce();
    expect(result.quotesExpired).toBeGreaterThanOrEqual(1);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM quotes WHERE id = ${q!.id}`;
    expect(row!.status).toBe('expired');
  });

  it('does NOT expire active quotes that are still fresh', async () => {
    const { invoiceId, pricingSnapshotId, tokenId } = await seedInvoice();
    const [q] = await testSql<[{ id: string }]>`
      INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
      VALUES (${invoiceId}, ${tokenId}, ${pricingSnapshotId}, '100000000', '100000000', '100000000', 'active', NOW() + interval '60 seconds')
      RETURNING id`;

    await expireStaleOnce();

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM quotes WHERE id = ${q!.id}`;
    expect(row!.status).toBe('active');
  });

  it('does NOT modify consumed quotes (they back payment attempts)', async () => {
    const { invoiceId, pricingSnapshotId, tokenId } = await seedInvoice();
    const [q] = await testSql<[{ id: string }]>`
      INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
      VALUES (${invoiceId}, ${tokenId}, ${pricingSnapshotId}, '100000000', '100000000', '100000000', 'consumed', NOW() - interval '5 minutes')
      RETURNING id`;

    await expireStaleOnce();

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM quotes WHERE id = ${q!.id}`;
    expect(row!.status).toBe('consumed');
  });
});

describe('AUD-023: retention pruning of ephemeral rows', () => {
  it('prunes wallet_challenges older than 24h past expires_at', async () => {
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const fresh = new Date(Date.now() - 60 * 60 * 1000);
    const [oldRow] = await testSql<[{ id: string }]>`
      INSERT INTO wallet_challenges (wallet_address, network, nonce_hash, message, expires_at)
      VALUES ('w-1', 'mainnet-beta', ${'nonce-' + bs58.encode(randomBytes(8))}, 'msg-1', ${old})
      RETURNING id`;
    const [freshRow] = await testSql<[{ id: string }]>`
      INSERT INTO wallet_challenges (wallet_address, network, nonce_hash, message, expires_at)
      VALUES ('w-2', 'mainnet-beta', ${'nonce-' + bs58.encode(randomBytes(8))}, 'msg-2', ${fresh})
      RETURNING id`;

    const result = await expireStaleOnce();
    expect(result.retentionPruned).toBeGreaterThanOrEqual(1);

    const [oldCheck] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM wallet_challenges WHERE id = ${oldRow!.id}`;
    expect(oldCheck!.count).toBe('0');
    const [freshCheck] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM wallet_challenges WHERE id = ${freshRow!.id}`;
    expect(freshCheck!.count).toBe('1');
  });

  it('prunes sessions older than 30 days past expires_at', async () => {
    const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    const recent = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    const [oldRow] = await testSql<[{ id: string }]>`
      INSERT INTO sessions (user_id, token_hash, expires_at)
      VALUES (${u!.id}, ${'old-' + bs58.encode(randomBytes(16))}, ${old})
      RETURNING id`;
    const [recentRow] = await testSql<[{ id: string }]>`
      INSERT INTO sessions (user_id, token_hash, expires_at)
      VALUES (${u!.id}, ${'recent-' + bs58.encode(randomBytes(16))}, ${recent})
      RETURNING id`;

    await expireStaleOnce();

    const [oldCheck] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM sessions WHERE id = ${oldRow!.id}`;
    expect(oldCheck!.count).toBe('0');
    const [recentCheck] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM sessions WHERE id = ${recentRow!.id}`;
    expect(recentCheck!.count).toBe('1');
  });

  it('prunes payment_attempt_tokens past expires_at', async () => {
    const kp = makeKp();
    const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${kp.pubkey}, NOW(), true)`;
    const [m] = await testSql<[{ id: string }]>`
      INSERT INTO merchants (user_id, name, default_currency, status)
      VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
    const [inv] = await testSql<[{ id: string }]>`
      INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, merchant_settlement_wallet, settlement_target_raw, status, expires_at)
      VALUES (${m!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', ${kp.pubkey}, '100000000', 'open', NOW() + interval '30 min')
      RETURNING id`;
    const [snap] = await testSql<[{ id: string }]>`
      INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
      VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id`;
    const [tok] = await testSql<[{ id: string }]>`
      SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;
    const [q] = await testSql<[{ id: string }]>`
      INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
      VALUES (${inv!.id}, ${tok!.id}, ${snap!.id}, '100000000', '100000000', '100000000', 'consumed', NOW() - interval '1 hour')
      RETURNING id`;
    const [att] = await testSql<[{ id: string }]>`
      INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status)
      VALUES (${inv!.id}, ${q!.id}, ${kp.pubkey}, ${tok!.id}, '100000000', '100000000', 'preparing')
      RETURNING id`;
    const [oldToken] = await testSql<[{ id: string }]>`
      INSERT INTO payment_attempt_tokens (payment_attempt_id, token_hash, expires_at)
      VALUES (${att!.id}, ${'tok-' + bs58.encode(randomBytes(16))}, NOW() - interval '1 hour')
      RETURNING id`;

    await expireStaleOnce();

    const [row] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM payment_attempt_tokens WHERE id = ${oldToken!.id}`;
    expect(row!.count).toBe('0');
  });

  it('prunes idempotency_keys past expires_at', async () => {
    const [oldRow] = await testSql<[{ id: string }]>`
      INSERT INTO idempotency_keys (scope, key_hash, request_hash, expires_at)
      VALUES ('test', ${'k-' + bs58.encode(randomBytes(16))}, 'req', NOW() - interval '1 hour')
      RETURNING id`;
    const [freshRow] = await testSql<[{ id: string }]>`
      INSERT INTO idempotency_keys (scope, key_hash, request_hash, expires_at)
      VALUES ('test', ${'k-' + bs58.encode(randomBytes(16))}, 'req', NOW() + interval '1 hour')
      RETURNING id`;

    await expireStaleOnce();

    const [oldCheck] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM idempotency_keys WHERE id = ${oldRow!.id}`;
    expect(oldCheck!.count).toBe('0');
    const [freshCheck] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM idempotency_keys WHERE id = ${freshRow!.id}`;
    expect(freshCheck!.count).toBe('1');
  });
});

describe('AUD-023: listInvoices status filter', () => {
  it('filters invoices by status when ?status= is provided', async () => {
    const kp = makeKp();
    const sessionToken = await walletAuth(kp);
    const createMerchant = await app.inject({
      method: 'POST',
      url: '/merchants',
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { name: `Filter Shop ${seed}`, defaultCurrency: 'USD' },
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

    // Seed 3 invoices with distinct statuses (bypass API so we control
    // status directly without walking through state transitions).
    for (const status of ['open', 'paid', 'cancelled'] as const) {
      await testSql`
        INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, merchant_settlement_wallet, settlement_target_raw, status, expires_at)
        VALUES (${merchant.id}, 1000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', ${kp.pubkey}, '100000000', ${status}, NOW() + interval '30 min')`;
    }

    const openRes = await app.inject({
      method: 'GET',
      url: '/invoices?status=open',
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(openRes.statusCode).toBe(200);
    const openInvoices = openRes.json().invoices;
    expect(openInvoices).toHaveLength(1);
    expect(openInvoices[0].status).toBe('open');

    const paidRes = await app.inject({
      method: 'GET',
      url: '/invoices?status=paid',
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(paidRes.json().invoices).toHaveLength(1);
    expect(paidRes.json().invoices[0].status).toBe('paid');

    // No filter → all 3
    const allRes = await app.inject({
      method: 'GET',
      url: '/invoices',
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(allRes.json().invoices).toHaveLength(3);
  });

  it('rejects an invalid status value with 400', async () => {
    const kp = makeKp();
    const sessionToken = await walletAuth(kp);

    const res = await app.inject({
      method: 'GET',
      url: '/invoices?status=bogus',
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(res.statusCode).toBe(400);
  });
});
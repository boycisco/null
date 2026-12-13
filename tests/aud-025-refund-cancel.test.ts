import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;
let seed = 400;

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
  const ch = await app.inject({
    method: 'POST',
    url: '/auth/challenge',
    payload: { address: kp.pubkey, network: 'mainnet-beta' },
  });
  const { message, nonce } = ch.json();
  const v = await app.inject({
    method: 'POST',
    url: '/auth/verify',
    payload: {
      address: kp.pubkey,
      network: 'mainnet-beta',
      nonce,
      signatureBase58: kp.sign(message),
    },
  });
  return v.json().sessionToken;
}

interface Seeded {
  sessionToken: string;
  userId: string;
  settlementId: string;
  merchantKp: { priv: Uint8Array; pubkey: string; sign: (m: string) => string };
}

async function seedSettlementWithRefund(args: {
  refundStatus: 'pending' | 'authorized' | 'submitted';
  amountRaw: bigint;
}): Promise<Seeded & { refundId: string; destination: string }> {
  const kp = makeKp();
  const destination = makeKp().pubkey;
  // walletAuth creates a user + user_wallets row for kp.pubkey. Don't
  // insert a second one — that's the unique constraint violation.
  const sessionToken = await walletAuth(kp);

  const [uw] = await testSql<[{ user_id: string }]>`
    SELECT user_id FROM user_wallets
    WHERE network = 'mainnet-beta' AND address = ${kp.pubkey}
    LIMIT 1`;
  const userId = uw!.user_id;

  const [m] = await testSql<[{ id: string }]>`
    INSERT INTO merchants (user_id, name, default_currency, status)
    VALUES (${userId}, ${'Shop ' + seed}, 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${kp.pubkey}, NOW(), true)`;
  const [inv] = await testSql<[{ id: string }]>`
    INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, merchant_settlement_wallet, settlement_target_raw, status, expires_at)
    VALUES (${m!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', ${kp.pubkey}, '100000000', 'paid', NOW() + interval '30 min')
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
    VALUES (${inv!.id}, ${q!.id}, ${kp.pubkey}, ${tok!.id}, '100000000', '100000000', 'succeeded')
    RETURNING id`;
  const [payTx] = await testSql<[{ id: string }]>`
    INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at, finalized_at)
    VALUES (${att!.id}, 'mainnet-beta', ${'pay-' + bs58.encode(randomBytes(16))}, 'payment', 'finalized', NOW(), NOW())
    RETURNING id`;
  const [st] = await testSql<[{ id: string }]>`
    INSERT INTO settlements (invoice_id, payment_attempt_id, transaction_id, merchant_wallet, network, settlement_mint, amount_raw, outstanding_before_raw, surplus_raw, status, verified_at)
    VALUES (${inv!.id}, ${att!.id}, ${payTx!.id}, ${kp.pubkey}, 'mainnet-beta', ${USDC_MINT}, '100000000', '100000000', 0, 'verified', NOW())
    RETURNING id`;

  // Optionally seed a transaction_id if status is 'submitted'.
  let transactionId: string | null = null;
  if (args.refundStatus === 'submitted') {
    const [rtx] = await testSql<[{ id: string }]>`
      INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at)
      VALUES (NULL, 'mainnet-beta', ${'refund-' + bs58.encode(randomBytes(16))}, 'refund', 'submitted', NOW())
      RETURNING id`;
    transactionId = rtx!.id;
  }

  const [refund] = await testSql<[{ id: string }]>`
    INSERT INTO refunds (settlement_id, merchant_id, destination_wallet, amount_raw, status, transaction_id)
    VALUES (${st!.id}, ${m!.id}, ${destination}, ${args.amountRaw.toString()}, ${args.refundStatus}, ${transactionId})
    RETURNING id`;

  return {
    sessionToken,
    userId,
    settlementId: st!.id,
    merchantKp: kp,
    refundId: refund!.id,
    destination,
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

describe('AUD-025: refund cancellation', () => {
  it('cancels a pending refund and releases reserved balance immediately', async () => {
    const s = await seedSettlementWithRefund({
      refundStatus: 'pending',
      amountRaw: 50_000_000n,
    });

    // Before cancel: 50 USDC reserved → 50 USDC available.
    const before = await app.inject({
      method: 'GET',
      url: `/settlements/${s.settlementId}/refundable`,
      headers: { authorization: `Bearer ${s.sessionToken}` },
    });
    expect(before.statusCode).toBe(200);
    expect(before.json().reserved).toBe('50000000');
    expect(before.json().available).toBe('50000000');

    // Cancel.
    const cancel = await app.inject({
      method: 'POST',
      url: `/refunds/${s.refundId}/cancel`,
      headers: { authorization: `Bearer ${s.sessionToken}` },
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe('cancelled');

    // After cancel: 0 reserved → 100 USDC available.
    const after = await app.inject({
      method: 'GET',
      url: `/settlements/${s.settlementId}/refundable`,
      headers: { authorization: `Bearer ${s.sessionToken}` },
    });
    expect(after.statusCode).toBe(200);
    expect(after.json().reserved).toBe('0');
    expect(after.json().available).toBe('100000000');
  });

  it('cancels an authorized refund', async () => {
    const s = await seedSettlementWithRefund({
      refundStatus: 'authorized',
      amountRaw: 30_000_000n,
    });

    const cancel = await app.inject({
      method: 'POST',
      url: `/refunds/${s.refundId}/cancel`,
      headers: { authorization: `Bearer ${s.sessionToken}` },
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe('cancelled');

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM refunds WHERE id = ${s.refundId}`;
    expect(row!.status).toBe('cancelled');
  });

  it('rejects cancelling a submitted refund (409 REFUND_NOT_CANCELLABLE)', async () => {
    const s = await seedSettlementWithRefund({
      refundStatus: 'submitted',
      amountRaw: 10_000_000n,
    });

    const res = await app.inject({
      method: 'POST',
      url: `/refunds/${s.refundId}/cancel`,
      headers: { authorization: `Bearer ${s.sessionToken}` },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('REFUND_NOT_CANCELLABLE');

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM refunds WHERE id = ${s.refundId}`;
    expect(row!.status).toBe('submitted');
  });

  it('returns 404 when cancelling another merchant\'s refund', async () => {
    const s = await seedSettlementWithRefund({
      refundStatus: 'pending',
      amountRaw: 10_000_000n,
    });

    // Different merchant attempts to cancel.
    const otherKp = makeKp();
    const otherSession = await walletAuth(otherKp);

    const res = await app.inject({
      method: 'POST',
      url: `/refunds/${s.refundId}/cancel`,
      headers: { authorization: `Bearer ${otherSession}` },
    });
    expect(res.statusCode).toBe(404);
  });

  it('frees the reserved balance so a new refund can be created afterwards', async () => {
    const s = await seedSettlementWithRefund({
      refundStatus: 'pending',
      amountRaw: 100_000_000n, // whole settlement amount
    });

    // Try to create a new refund before cancel — rejected (all reserved).
    const beforeRes = await app.inject({
      method: 'POST',
      url: `/settlements/${s.settlementId}/refunds`,
      headers: { authorization: `Bearer ${s.sessionToken}` },
      payload: { destinationWallet: makeKp().pubkey, amountRaw: '1000000' },
    });
    expect(beforeRes.statusCode).toBe(409);

    // Cancel the blocking refund.
    const cancel = await app.inject({
      method: 'POST',
      url: `/refunds/${s.refundId}/cancel`,
      headers: { authorization: `Bearer ${s.sessionToken}` },
    });
    expect(cancel.statusCode).toBe(200);

    // Now create a new refund — succeeds because balance is free.
    const afterRes = await app.inject({
      method: 'POST',
      url: `/settlements/${s.settlementId}/refunds`,
      headers: { authorization: `Bearer ${s.sessionToken}` },
      payload: { destinationWallet: makeKp().pubkey, amountRaw: '1000000' },
    });
    expect(afterRes.statusCode).toBe(201);
  });
});
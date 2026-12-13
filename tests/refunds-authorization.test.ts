import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { seedReference } from '../src/reference/service.js';
import {
  authorizeRefund,
  buildAuthorizationMessageForRefund,
  buildRefundAuthorizationMessage,
} from '../src/refunds/authorization.js';
import { createRefundRequest } from '../src/refunds/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function makeKeypair() {
  const priv = new Uint8Array(randomBytes(32));
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  const sign = (msg: string) =>
    bs58.encode(ed25519.sign(new TextEncoder().encode(msg), priv));
  return { priv, pubkey, sign };
}

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
}

async function makeSettlementWithMerchantKeypair(amountRaw = 100_000_000n): Promise<{
  userId: string;
  merchantId: string;
  settlementId: string;
  merchantKp: { priv: Uint8Array; pubkey: string; sign: (m: string) => string };
}> {
  const merchantKp = makeKeypair();

  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${makeKeypair().pubkey}, NOW(), true)`;

  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${merchantKp.pubkey}, NOW(), true)`;

  const [inv] = await testSql<[{ id: string }]>`
    INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at)
    VALUES (${m!.id}, 1000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', ${amountRaw.toString()}, 'paid', NOW() + interval '30 minutes')
    RETURNING id
  `;

  const [snap] = await testSql<[{ id: string }]>`
    INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
    VALUES ('USDC', 'USD', 1.0, 'test', 'fresh')
    RETURNING id
  `;

  const [tok] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;

  const [q] = await testSql<[{ id: string }]>`
    INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
    VALUES (${inv!.id}, ${tok!.id}, ${snap!.id}, ${amountRaw.toString()}, ${amountRaw.toString()}, ${amountRaw.toString()}, 'consumed', NOW() + interval '60 seconds')
    RETURNING id
  `;

  const [a] = await testSql<[{ id: string }]>`
    INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status)
    VALUES (${inv!.id}, ${q!.id}, ${makeKeypair().pubkey}, ${tok!.id}, ${amountRaw.toString()}, ${amountRaw.toString()}, 'succeeded')
    RETURNING id
  `;

  const [tx] = await testSql<[{ id: string }]>`
    INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at, confirmed_at, finalized_at)
    VALUES (${a!.id}, 'mainnet-beta', ${'sig-' + bs58.encode(randomBytes(32)).slice(0, 40)}, 'payment', 'finalized', NOW(), NOW(), NOW())
    RETURNING id
  `;

  const [s] = await testSql<[{ id: string }]>`
    INSERT INTO settlements (invoice_id, payment_attempt_id, transaction_id, merchant_wallet, network, settlement_mint, amount_raw, outstanding_before_raw, surplus_raw, status, verified_at)
    VALUES (${inv!.id}, ${a!.id}, ${tx!.id}, ${merchantKp.pubkey}, 'mainnet-beta', ${USDC_MINT}, ${amountRaw.toString()}, ${amountRaw.toString()}, 0, 'verified', NOW())
    RETURNING id
  `;

  return { userId: u!.id, merchantId: m!.id, settlementId: s!.id, merchantKp };
}

beforeAll(async () => {
  await seedReference();
  await cleanState();
});
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

// =============================================================================
// Message format
// =============================================================================

describe('refund authorization — message format', () => {
  it('builds a deterministic, single-purpose message', () => {
    const msg = buildRefundAuthorizationMessage({
      refundId: 'abc-123',
      settlementId: 'def-456',
      destinationWallet: 'Dest111',
      amountRaw: '5000000',
    });

    expect(msg).toContain('null refund authorization');
    expect(msg).toContain('Refund ID: abc-123');
    expect(msg).toContain('Settlement ID: def-456');
    expect(msg).toContain('Destination: Dest111');
    expect(msg).toContain('Amount (raw units): 5000000');
    expect(msg).toContain('Nonce: abc-123');
    expect(msg).toContain('This signature does not itself move funds');
  });

  it('produces a different message for different refunds', () => {
    const a = buildRefundAuthorizationMessage({
      refundId: 'refund-a',
      settlementId: 'settlement-1',
      destinationWallet: 'Dest1',
      amountRaw: '1000',
    });
    const b = buildRefundAuthorizationMessage({
      refundId: 'refund-b',
      settlementId: 'settlement-1',
      destinationWallet: 'Dest1',
      amountRaw: '1000',
    });
    expect(a).not.toBe(b);
  });
});

// =============================================================================
// authorizeRefund — happy path
// =============================================================================

describe('refund authorization — happy path', () => {
  it('transitions pending → authorized with a valid signature', async () => {
    const s = await makeSettlementWithMerchantKeypair();
    const refund = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: makeKeypair().pubkey,
      amountRaw: 10_000_000n,
    });

    const { message } = await buildAuthorizationMessageForRefund({
      userId: s.userId,
      refundId: refund.id,
    });
    const signature = s.merchantKp.sign(message);

    const result = await authorizeRefund({
      userId: s.userId,
      refundId: refund.id,
      signatureBase58: signature,
    });

    expect(result.alreadyAuthorized).toBe(false);
    expect(result.refund.status).toBe('authorized');
    expect(result.refund.authorizedAt).not.toBeNull();

    const [dbRow] = await testSql<[{ status: string; authorized_at: Date | null }]>`
      SELECT status, authorized_at FROM refunds WHERE id = ${refund.id}
    `;
    expect(dbRow!.status).toBe('authorized');
    expect(dbRow!.authorized_at).not.toBeNull();
  });

  it('is idempotent on repeated authorization', async () => {
    const s = await makeSettlementWithMerchantKeypair();
    const refund = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: makeKeypair().pubkey,
      amountRaw: 5_000_000n,
    });

    const { message } = await buildAuthorizationMessageForRefund({
      userId: s.userId,
      refundId: refund.id,
    });
    const signature = s.merchantKp.sign(message);

    const first = await authorizeRefund({
      userId: s.userId,
      refundId: refund.id,
      signatureBase58: signature,
    });
    expect(first.alreadyAuthorized).toBe(false);

    const second = await authorizeRefund({
      userId: s.userId,
      refundId: refund.id,
      signatureBase58: signature,
    });
    expect(second.alreadyAuthorized).toBe(true);
    expect(second.refund.status).toBe('authorized');
  });
});

// =============================================================================
// authorizeRefund — errors
// =============================================================================

describe('refund authorization — errors', () => {
  it('rejects a signature from the wrong wallet', async () => {
    const s = await makeSettlementWithMerchantKeypair();
    const refund = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: makeKeypair().pubkey,
      amountRaw: 10_000_000n,
    });

    const { message } = await buildAuthorizationMessageForRefund({
      userId: s.userId,
      refundId: refund.id,
    });
    // Sign with a DIFFERENT keypair
    const attacker = makeKeypair();
    const badSig = attacker.sign(message);

    await expect(
      authorizeRefund({
        userId: s.userId,
        refundId: refund.id,
        signatureBase58: badSig,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_SIGNATURE' });

    const [dbRow] = await testSql<[{ status: string }]>`
      SELECT status FROM refunds WHERE id = ${refund.id}
    `;
    expect(dbRow!.status).toBe('pending');
  });

  it('rejects a signature over the wrong message', async () => {
    const s = await makeSettlementWithMerchantKeypair();
    const refund = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: makeKeypair().pubkey,
      amountRaw: 10_000_000n,
    });

    // Sign a different message (e.g., attempt to authorize a different amount)
    const wrongMsg = buildRefundAuthorizationMessage({
      refundId: refund.id,
      settlementId: refund.settlementId,
      destinationWallet: refund.destinationWallet,
      amountRaw: '999999999999', // wrong amount
    });
    const badSig = s.merchantKp.sign(wrongMsg);

    await expect(
      authorizeRefund({
        userId: s.userId,
        refundId: refund.id,
        signatureBase58: badSig,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_SIGNATURE' });
  });

  it('rejects malformed base58 signature', async () => {
    const s = await makeSettlementWithMerchantKeypair();
    const refund = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: makeKeypair().pubkey,
      amountRaw: 1_000_000n,
    });

    await expect(
      authorizeRefund({
        userId: s.userId,
        refundId: refund.id,
        signatureBase58: 'not-valid-base58!!!',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_SIGNATURE' });
  });

  it('rejects when caller does not own the merchant', async () => {
    const s = await makeSettlementWithMerchantKeypair();
    const refund = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: makeKeypair().pubkey,
      amountRaw: 1_000_000n,
    });

    const { message } = await buildAuthorizationMessageForRefund({
      userId: s.userId,
      refundId: refund.id,
    });
    const signature = s.merchantKp.sign(message);

    const [otherUser] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    await expect(
      authorizeRefund({
        userId: otherUser!.id,
        refundId: refund.id,
        signatureBase58: signature,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects unknown refund', async () => {
    const s = await makeSettlementWithMerchantKeypair();
    await expect(
      authorizeRefund({
        userId: s.userId,
        refundId: '00000000-0000-0000-0000-000000000000',
        signatureBase58: 'whatever',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects refunds already in submitted status', async () => {
    const s = await makeSettlementWithMerchantKeypair();
    const refund = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: makeKeypair().pubkey,
      amountRaw: 1_000_000n,
    });
    await testSql`UPDATE refunds SET status = 'submitted' WHERE id = ${refund.id}`;

    const { message } = await buildAuthorizationMessageForRefund({
      userId: s.userId,
      refundId: refund.id,
    });
    const signature = s.merchantKp.sign(message);

    await expect(
      authorizeRefund({
        userId: s.userId,
        refundId: refund.id,
        signatureBase58: signature,
      }),
    ).rejects.toMatchObject({ code: 'REFUND_NOT_AUTHORIZABLE' });
  });
});

// =============================================================================
// buildAuthorizationMessageForRefund
// =============================================================================

describe('buildAuthorizationMessageForRefund', () => {
  it('returns the message, merchant wallet, and refund record', async () => {
    const s = await makeSettlementWithMerchantKeypair();
    const refund = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: makeKeypair().pubkey,
      amountRaw: 2_000_000n,
    });

    const result = await buildAuthorizationMessageForRefund({
      userId: s.userId,
      refundId: refund.id,
    });

    expect(result.message).toContain(refund.id);
    expect(result.message).toContain(refund.settlementId);
    expect(result.merchantWallet).toBe(s.merchantKp.pubkey);
    expect(result.refund.id).toBe(refund.id);
  });

  it('rejects non-owner', async () => {
    const s = await makeSettlementWithMerchantKeypair();
    const refund = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: makeKeypair().pubkey,
      amountRaw: 1_000_000n,
    });

    const [otherUser] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    await expect(
      buildAuthorizationMessageForRefund({
        userId: otherUser!.id,
        refundId: refund.id,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
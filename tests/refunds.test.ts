import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import bs58 from 'bs58';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { seedReference } from '../src/reference/service.js';
import {
  computeRefundableBalance,
  createRefundRequest,
  getRefund,
  listRefundsForSettlement,
} from '../src/refunds/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function randomAddress(): string {
  return bs58.encode(randomBytes(32));
}

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
}

async function makeSettlement(args: { amountRaw?: bigint } = {}): Promise<{
  userId: string;
  merchantId: string;
  settlementId: string;
  merchantWallet: string;
}> {
  const amount = args.amountRaw ?? 100_000_000n; // 100 USDC default

  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${randomAddress()}, NOW(), true)`;

  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${randomAddress()}, NOW(), true)`;

  const [inv] = await testSql<[{ id: string }]>`
    INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at)
    VALUES (${m!.id}, 1000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', ${amount.toString()}, 'paid', NOW() + interval '30 minutes')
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
    VALUES (${inv!.id}, ${tok!.id}, ${snap!.id}, ${amount.toString()}, ${amount.toString()}, ${amount.toString()}, 'consumed', NOW() + interval '60 seconds')
    RETURNING id
  `;

  const [a] = await testSql<[{ id: string }]>`
    INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status)
    VALUES (${inv!.id}, ${q!.id}, ${randomAddress()}, ${tok!.id}, ${amount.toString()}, ${amount.toString()}, 'succeeded')
    RETURNING id
  `;

  const [tx] = await testSql<[{ id: string }]>`
    INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at, confirmed_at, finalized_at)
    VALUES (${a!.id}, 'mainnet-beta', ${'sig-' + bs58.encode(randomBytes(32)).slice(0, 40)}, 'payment', 'finalized', NOW(), NOW(), NOW())
    RETURNING id
  `;

  const merchantWallet = randomAddress();
  const [s] = await testSql<[{ id: string }]>`
    INSERT INTO settlements (invoice_id, payment_attempt_id, transaction_id, merchant_wallet, network, settlement_mint, amount_raw, outstanding_before_raw, surplus_raw, status, verified_at)
    VALUES (${inv!.id}, ${a!.id}, ${tx!.id}, ${merchantWallet}, 'mainnet-beta', ${USDC_MINT}, ${amount.toString()}, ${amount.toString()}, 0, 'verified', NOW())
    RETURNING id
  `;

  return {
    userId: u!.id,
    merchantId: m!.id,
    settlementId: s!.id,
    merchantWallet,
  };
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
// computeRefundableBalance
// =============================================================================

describe('refunds - computeRefundableBalance', () => {
  it('returns full settlement amount when no refunds exist', async () => {
    const s = await makeSettlement({ amountRaw: 100_000_000n });
    const balance = await computeRefundableBalance(s.settlementId);
    expect(balance.settlementAmount).toBe(100_000_000n);
    expect(balance.reserved).toBe(0n);
    expect(balance.available).toBe(100_000_000n);
  });

  it('subtracts pending refunds', async () => {
    const s = await makeSettlement({ amountRaw: 100_000_000n });
    await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: randomAddress(),
      amountRaw: 30_000_000n,
    });
    const balance = await computeRefundableBalance(s.settlementId);
    expect(balance.reserved).toBe(30_000_000n);
    expect(balance.available).toBe(70_000_000n);
  });

  it('does not count cancelled/failed/expired refunds', async () => {
    const s = await makeSettlement({ amountRaw: 100_000_000n });
    const r = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: randomAddress(),
      amountRaw: 30_000_000n,
    });
    // Manually transition to cancelled (10a doesn't yet provide the transition API)
    await testSql`UPDATE refunds SET status = 'cancelled' WHERE id = ${r.id}`;

    const balance = await computeRefundableBalance(s.settlementId);
    expect(balance.reserved).toBe(0n);
    expect(balance.available).toBe(100_000_000n);
  });

  it('rejects non-verified settlement', async () => {
    const s = await makeSettlement();
    await testSql`UPDATE settlements SET status = 'pending' WHERE id = ${s.settlementId}`;
    await expect(computeRefundableBalance(s.settlementId)).rejects.toMatchObject({
      code: 'SETTLEMENT_NOT_VERIFIED',
    });
  });

  it('rejects unknown settlement', async () => {
    await expect(
      computeRefundableBalance('00000000-0000-0000-0000-000000000000'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// =============================================================================
// createRefundRequest — happy path
// =============================================================================

describe('refunds - createRefundRequest happy path', () => {
  it('creates a pending refund', async () => {
    const s = await makeSettlement({ amountRaw: 100_000_000n });
    const dest = randomAddress();
    const refund = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: dest,
      amountRaw: 25_000_000n,
    });

    expect(refund.status).toBe('pending');
    expect(refund.amountRaw).toBe('25000000');
    expect(refund.destinationWallet).toBe(dest);
    expect(refund.settlementId).toBe(s.settlementId);
    expect(refund.merchantId).toBe(s.merchantId);
    expect(refund.authorizedAt).toBeNull();
    expect(refund.completedAt).toBeNull();
  });

  it('supports multiple partial refunds up to the settlement amount', async () => {
    const s = await makeSettlement({ amountRaw: 100_000_000n });

    const r1 = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: randomAddress(),
      amountRaw: 40_000_000n,
    });
    const r2 = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: randomAddress(),
      amountRaw: 60_000_000n,
    });

    expect(r1.id).not.toBe(r2.id);

    const balance = await computeRefundableBalance(s.settlementId);
    expect(balance.reserved).toBe(100_000_000n);
    expect(balance.available).toBe(0n);
  });
});

// =============================================================================
// createRefundRequest — validation
// =============================================================================

describe('refunds - createRefundRequest validation', () => {
  it('rejects non-positive amount', async () => {
    const s = await makeSettlement();
    await expect(
      createRefundRequest({
        userId: s.userId,
        settlementId: s.settlementId,
        destinationWallet: randomAddress(),
        amountRaw: 0n,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });
  });

  it('rejects invalid Solana destination', async () => {
    const s = await makeSettlement();
    await expect(
      createRefundRequest({
        userId: s.userId,
        settlementId: s.settlementId,
        destinationWallet: 'not-a-wallet',
        amountRaw: 1_000_000n,
      }),
    ).rejects.toThrow(/invalid Solana/);
  });

  it('rejects when caller does not own the merchant', async () => {
    const s = await makeSettlement();
    const [otherUser] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    await expect(
      createRefundRequest({
        userId: otherUser!.id,
        settlementId: s.settlementId,
        destinationWallet: randomAddress(),
        amountRaw: 1_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects unknown settlement', async () => {
    const s = await makeSettlement();
    await expect(
      createRefundRequest({
        userId: s.userId,
        settlementId: '00000000-0000-0000-0000-000000000000',
        destinationWallet: randomAddress(),
        amountRaw: 1_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects unverified settlement', async () => {
    const s = await makeSettlement();
    await testSql`UPDATE settlements SET status = 'pending' WHERE id = ${s.settlementId}`;
    await expect(
      createRefundRequest({
        userId: s.userId,
        settlementId: s.settlementId,
        destinationWallet: randomAddress(),
        amountRaw: 1_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'SETTLEMENT_NOT_VERIFIED' });
  });

  it('rejects when amount exceeds available balance', async () => {
    const s = await makeSettlement({ amountRaw: 100_000_000n });
    await expect(
      createRefundRequest({
        userId: s.userId,
        settlementId: s.settlementId,
        destinationWallet: randomAddress(),
        amountRaw: 100_000_001n,
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_REFUNDABLE_BALANCE' });
  });

  it('rejects when cumulative refunds exceed balance', async () => {
    const s = await makeSettlement({ amountRaw: 100_000_000n });
    await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: randomAddress(),
      amountRaw: 80_000_000n,
    });

    await expect(
      createRefundRequest({
        userId: s.userId,
        settlementId: s.settlementId,
        destinationWallet: randomAddress(),
        amountRaw: 30_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_REFUNDABLE_BALANCE' });
  });
});

// =============================================================================
// createRefundRequest — concurrency
// =============================================================================

describe('refunds - createRefundRequest concurrency', () => {
  it('two concurrent refunds cannot both exceed available balance', async () => {
    const s = await makeSettlement({ amountRaw: 100_000_000n });

    // Both ask for 60 USDC — combined 120 USDC, which exceeds 100 available.
    // Exactly one should succeed, the other should fail.
    const results = await Promise.allSettled([
      createRefundRequest({
        userId: s.userId,
        settlementId: s.settlementId,
        destinationWallet: randomAddress(),
        amountRaw: 60_000_000n,
      }),
      createRefundRequest({
        userId: s.userId,
        settlementId: s.settlementId,
        destinationWallet: randomAddress(),
        amountRaw: 60_000_000n,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]!.status === 'rejected') {
      expect(rejected[0]!.reason).toMatchObject({
        code: 'INSUFFICIENT_REFUNDABLE_BALANCE',
      });
    }

    // DB invariant: only 1 refund exists
    const [count] = await testSql<[{ n: string }]>`
      SELECT COUNT(*)::text AS n FROM refunds WHERE settlement_id = ${s.settlementId}
    `;
    expect(count!.n).toBe('1');
  });

  it('two concurrent refunds each under the limit both succeed', async () => {
    const s = await makeSettlement({ amountRaw: 100_000_000n });

    // 30 + 30 = 60, under the 100 available
    const results = await Promise.allSettled([
      createRefundRequest({
        userId: s.userId,
        settlementId: s.settlementId,
        destinationWallet: randomAddress(),
        amountRaw: 30_000_000n,
      }),
      createRefundRequest({
        userId: s.userId,
        settlementId: s.settlementId,
        destinationWallet: randomAddress(),
        amountRaw: 30_000_000n,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled).toHaveLength(2);

    const balance = await computeRefundableBalance(s.settlementId);
    expect(balance.reserved).toBe(60_000_000n);
    expect(balance.available).toBe(40_000_000n);
  });
});

// =============================================================================
// getRefund / listRefundsForSettlement
// =============================================================================

describe('refunds - read operations', () => {
  it('getRefund returns only for the owning user', async () => {
    const s = await makeSettlement();
    const refund = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: randomAddress(),
      amountRaw: 5_000_000n,
    });

    const fetched = await getRefund({ userId: s.userId, refundId: refund.id });
    expect(fetched.id).toBe(refund.id);

    const [otherUser] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    await expect(
      getRefund({ userId: otherUser!.id, refundId: refund.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('listRefundsForSettlement returns all refunds ordered by created_at', async () => {
    const s = await makeSettlement({ amountRaw: 100_000_000n });
    const r1 = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: randomAddress(),
      amountRaw: 10_000_000n,
    });
    const r2 = await createRefundRequest({
      userId: s.userId,
      settlementId: s.settlementId,
      destinationWallet: randomAddress(),
      amountRaw: 20_000_000n,
    });

    const list = await listRefundsForSettlement({
      userId: s.userId,
      settlementId: s.settlementId,
    });
    expect(list).toHaveLength(2);
    expect(list[0]!.id).toBe(r1.id);
    expect(list[1]!.id).toBe(r2.id);
  });

  it('listRefundsForSettlement rejects non-owner', async () => {
    const s = await makeSettlement();
    const [otherUser] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    await expect(
      listRefundsForSettlement({
        userId: otherUser!.id,
        settlementId: s.settlementId,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
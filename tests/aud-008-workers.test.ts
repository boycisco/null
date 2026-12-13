import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { expireStaleOnce } from '../src/workers/expiry.js';
import { reconcileStaleOnce } from '../src/workers/reconcile.js';
import { reconcileRefund } from '../src/refunds/transaction.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import { deriveAta } from '../src/solana/usdc-account.js';
import { seedReference } from '../src/reference/service.js';
import type { ParsedTransaction } from '../src/solana/types.js';
import { SPL_TOKEN_PROGRAM } from '../src/solana/transfers.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';

function makeKp(): { priv: Uint8Array; pubkey: string } {
  const priv = new Uint8Array(randomBytes(32));
  return { priv, pubkey: bs58.encode(ed25519.getPublicKey(priv)) };
}

function fixtureRpc(): FixtureSolanaRpc {
  return new FixtureSolanaRpc({
    blockhash: FIXED_BLOCKHASH,
    lastValidBlockHeight: 250_000_500,
  });
}

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots, outbox_events CASCADE`;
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
// AUD-008.1 — pending_reconciliation TTL expiry
// =============================================================================

describe('AUD-008: pending_reconciliation TTL', () => {
  it('expires a pending_reconciliation attempt older than 24h', async () => {
    const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    const m = makeKp();
    const [mch] = await testSql<[{ id: string }]>`
      INSERT INTO merchants (user_id, name, default_currency, status)
      VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id
    `;
    const [inv] = await testSql<[{ id: string }]>`
      INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at)
      VALUES (${mch!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', '100000000', 'open', NOW() + interval '30 min')
      RETURNING id
    `;
    const [snap] = await testSql<[{ id: string }]>`
      INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
      VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id
    `;
    const [tok] = await testSql<[{ id: string }]>`
      SELECT id FROM payment_tokens WHERE network='mainnet-beta' AND symbol='USDC' LIMIT 1
    `;
    const [q] = await testSql<[{ id: string }]>`
      INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
      VALUES (${inv!.id}, ${tok!.id}, ${snap!.id}, '100000000', '100000000', '100000000', 'consumed', NOW() - interval '1 hour')
      RETURNING id
    `;
    const [att] = await testSql<[{ id: string }]>`
      INSERT INTO payment_attempts
        (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status, updated_at)
      VALUES
        (${inv!.id}, ${q!.id}, ${m.pubkey}, ${tok!.id}, '100000000', '100000000', 'pending_reconciliation', NOW() - interval '25 hours')
      RETURNING id
    `;

    const result = await expireStaleOnce();
    expect(result.attemptsExpired).toBeGreaterThanOrEqual(1);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM payment_attempts WHERE id = ${att!.id}
    `;
    expect(row!.status).toBe('expired');
  });

  it('does not expire a recent pending_reconciliation attempt', async () => {
    const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    const m = makeKp();
    const [mch] = await testSql<[{ id: string }]>`
      INSERT INTO merchants (user_id, name, default_currency, status)
      VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id
    `;
    const [inv] = await testSql<[{ id: string }]>`
      INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at)
      VALUES (${mch!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', '100000000', 'open', NOW() + interval '30 min')
      RETURNING id
    `;
    const [snap] = await testSql<[{ id: string }]>`
      INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
      VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id
    `;
    const [tok] = await testSql<[{ id: string }]>`
      SELECT id FROM payment_tokens WHERE network='mainnet-beta' AND symbol='USDC' LIMIT 1
    `;
    const [q] = await testSql<[{ id: string }]>`
      INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
      VALUES (${inv!.id}, ${tok!.id}, ${snap!.id}, '100000000', '100000000', '100000000', 'consumed', NOW() - interval '1 hour')
      RETURNING id
    `;
    const [att] = await testSql<[{ id: string }]>`
      INSERT INTO payment_attempts
        (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status, updated_at)
      VALUES
        (${inv!.id}, ${q!.id}, ${m.pubkey}, ${tok!.id}, '100000000', '100000000', 'pending_reconciliation', NOW() - interval '10 min')
      RETURNING id
    `;

    await expireStaleOnce();

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM payment_attempts WHERE id = ${att!.id}
    `;
    expect(row!.status).toBe('pending_reconciliation');
  });

  it('expires a pending_reconciliation refund older than 24h', async () => {
    const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    const m = makeKp();
    const [mch] = await testSql<[{ id: string }]>`
      INSERT INTO merchants (user_id, name, default_currency, status)
      VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id
    `;
    const [inv] = await testSql<[{ id: string }]>`
      INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at)
      VALUES (${mch!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', '100000000', 'paid', NOW() + interval '30 min')
      RETURNING id
    `;
    const [snap] = await testSql<[{ id: string }]>`
      INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
      VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id
    `;
    const [tok] = await testSql<[{ id: string }]>`
      SELECT id FROM payment_tokens WHERE network='mainnet-beta' AND symbol='USDC' LIMIT 1
    `;
    const [q] = await testSql<[{ id: string }]>`
      INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
      VALUES (${inv!.id}, ${tok!.id}, ${snap!.id}, '100000000', '100000000', '100000000', 'consumed', NOW() - interval '1 hour')
      RETURNING id
    `;
    const [att] = await testSql<[{ id: string }]>`
      INSERT INTO payment_attempts
        (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status)
      VALUES
        (${inv!.id}, ${q!.id}, ${m.pubkey}, ${tok!.id}, '100000000', '100000000', 'succeeded')
      RETURNING id
    `;
    const [bt] = await testSql<[{ id: string }]>`
      INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at)
      VALUES (${att!.id}, 'mainnet-beta', ${'sig-' + bs58.encode(randomBytes(16))}, 'payment', 'finalized', NOW())
      RETURNING id
    `;
    const [st] = await testSql<[{ id: string }]>`
      INSERT INTO settlements (invoice_id, payment_attempt_id, transaction_id, merchant_wallet, network, settlement_mint, amount_raw, outstanding_before_raw, surplus_raw, status, verified_at)
      VALUES (${inv!.id}, ${att!.id}, ${bt!.id}, ${m.pubkey}, 'mainnet-beta', ${USDC_MINT}, '100000000', '100000000', 0, 'verified', NOW())
      RETURNING id
    `;
    const [rtx] = await testSql<[{ id: string }]>`
      INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at)
      VALUES (NULL, 'mainnet-beta', ${'refund-' + bs58.encode(randomBytes(16))}, 'refund', 'submitted', NOW())
      RETURNING id
    `;
    const [refund] = await testSql<[{ id: string }]>`
      INSERT INTO refunds (settlement_id, merchant_id, destination_wallet, amount_raw, status, transaction_id, updated_at)
      VALUES (${st!.id}, ${mch!.id}, ${makeKp().pubkey}, '10000000', 'pending_reconciliation', ${rtx!.id}, NOW() - interval '25 hours')
      RETURNING id
    `;

    const result = await expireStaleOnce();
    expect(result.refundsExpired).toBeGreaterThanOrEqual(1);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM refunds WHERE id = ${refund!.id}
    `;
    expect(row!.status).toBe('expired');
  });
});

// =============================================================================
// AUD-008.2 — ORDER BY deterministic batching (no starvation)
// =============================================================================

describe('AUD-008: reconcileStaleOnce deterministic ordering', () => {
  it('picks the oldest refunds first (ORDER BY updated_at ASC)', async () => {
    // Seed 3 submitted refunds with staggered updated_at.
    // All have old blockchain tx submitted_at → UNFINALIZED_TIMEOUT path fires
    // → each becomes pending_reconciliation. Batch size 2 → 2 oldest picked.
    const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    const m = makeKp();
    const [mch] = await testSql<[{ id: string }]>`
      INSERT INTO merchants (user_id, name, default_currency, status)
      VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id
    `;
    const [inv] = await testSql<[{ id: string }]>`
      INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at)
      VALUES (${mch!.id}, 30000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', '300000000', 'paid', NOW() + interval '30 min')
      RETURNING id
    `;
    const [snap] = await testSql<[{ id: string }]>`
      INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
      VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id
    `;
    const [tok] = await testSql<[{ id: string }]>`
      SELECT id FROM payment_tokens WHERE network='mainnet-beta' AND symbol='USDC' LIMIT 1
    `;
    const [q] = await testSql<[{ id: string }]>`
      INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
      VALUES (${inv!.id}, ${tok!.id}, ${snap!.id}, '300000000', '300000000', '300000000', 'consumed', NOW() - interval '1 hour')
      RETURNING id
    `;
    const [att] = await testSql<[{ id: string }]>`
      INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status)
      VALUES (${inv!.id}, ${q!.id}, ${m.pubkey}, ${tok!.id}, '300000000', '300000000', 'succeeded')
      RETURNING id
    `;
    const [payTx] = await testSql<[{ id: string }]>`
      INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at)
      VALUES (${att!.id}, 'mainnet-beta', ${'pay-' + bs58.encode(randomBytes(16))}, 'payment', 'finalized', NOW())
      RETURNING id
    `;
    const [st] = await testSql<[{ id: string }]>`
      INSERT INTO settlements (invoice_id, payment_attempt_id, transaction_id, merchant_wallet, network, settlement_mint, amount_raw, outstanding_before_raw, surplus_raw, status, verified_at)
      VALUES (${inv!.id}, ${att!.id}, ${payTx!.id}, ${m.pubkey}, 'mainnet-beta', ${USDC_MINT}, '300000000', '300000000', 0, 'verified', NOW())
      RETURNING id
    `;

    // Create 3 refunds with distinct updated_at + blockchain tx submitted_at
    // (all old enough that reconcileRefund will timeout → pending_recon)
    const refunds: { id: string; label: string }[] = [];
    const staggered = [
      { ageMin: 10, label: 'A_oldest' },
      { ageMin: 5, label: 'B_middle' },
      { ageMin: 1, label: 'C_newest' },
    ];
    for (const s of staggered) {
      const [rtx] = await testSql<[{ id: string }]>`
        INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at)
        VALUES (NULL, 'mainnet-beta', ${'refund-' + s.label + '-' + bs58.encode(randomBytes(8))}, 'refund', 'submitted', NOW() - interval '20 min')
        RETURNING id
      `;
      const [r] = await testSql<[{ id: string }]>`
        INSERT INTO refunds (settlement_id, merchant_id, destination_wallet, amount_raw, status, transaction_id, updated_at)
        VALUES (${st!.id}, ${mch!.id}, ${makeKp().pubkey}, '50000000', 'submitted', ${rtx!.id}, NOW() - (interval '1 min' * ${s.ageMin}))
        RETURNING id
      `;
      refunds.push({ id: r!.id, label: s.label });
    }

    const rpc = fixtureRpc();
    const result = await reconcileStaleOnce({ rpc, batchSize: 2 });
    expect(result.refundsTried).toBe(2);

    // A (oldest) and B (middle) should be reconciled → pending_reconciliation.
    // C (newest) should still be 'submitted' — not picked due to batchSize=2.
    for (const r of refunds) {
      const [row] = await testSql<[{ status: string }]>`
        SELECT status FROM refunds WHERE id = ${r.id}
      `;
      if (r.label === 'C_newest') {
        expect(row!.status).toBe('submitted');
      } else {
        expect(row!.status).toBe('pending_reconciliation');
      }
    }
  });
});

// =============================================================================
// AUD-008.3 — CAS guard prevents duplicate RefundCompleted events
// =============================================================================

describe('AUD-008: reconcileRefund CAS prevents duplicate events', () => {
  it('emits exactly one RefundCompleted event under concurrent reconcile', async () => {
    const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    const m = makeKp();
    const [mch] = await testSql<[{ id: string }]>`
      INSERT INTO merchants (user_id, name, default_currency, status)
      VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id
    `;
    const [inv] = await testSql<[{ id: string }]>`
      INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at)
      VALUES (${mch!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', '100000000', 'paid', NOW() + interval '30 min')
      RETURNING id
    `;
    const [snap] = await testSql<[{ id: string }]>`
      INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
      VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id
    `;
    const [tok] = await testSql<[{ id: string }]>`
      SELECT id FROM payment_tokens WHERE network='mainnet-beta' AND symbol='USDC' LIMIT 1
    `;
    const [q] = await testSql<[{ id: string }]>`
      INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
      VALUES (${inv!.id}, ${tok!.id}, ${snap!.id}, '100000000', '100000000', '100000000', 'consumed', NOW() - interval '1 hour')
      RETURNING id
    `;
    const [att] = await testSql<[{ id: string }]>`
      INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status)
      VALUES (${inv!.id}, ${q!.id}, ${m.pubkey}, ${tok!.id}, '100000000', '100000000', 'succeeded')
      RETURNING id
    `;
    const [payTx] = await testSql<[{ id: string }]>`
      INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at)
      VALUES (${att!.id}, 'mainnet-beta', ${'pay-' + bs58.encode(randomBytes(16))}, 'payment', 'finalized', NOW())
      RETURNING id
    `;
    const [st] = await testSql<[{ id: string }]>`
      INSERT INTO settlements (invoice_id, payment_attempt_id, transaction_id, merchant_wallet, network, settlement_mint, amount_raw, outstanding_before_raw, surplus_raw, status, verified_at)
      VALUES (${inv!.id}, ${att!.id}, ${payTx!.id}, ${m.pubkey}, 'mainnet-beta', ${USDC_MINT}, '100000000', '100000000', 0, 'verified', NOW())
      RETURNING id
    `;

    const destKp = makeKp();
    const merchantAta = await deriveAta({ mint: USDC_MINT, owner: m.pubkey });
    const destAta = await deriveAta({ mint: USDC_MINT, owner: destKp.pubkey });
    const refundSig = 'refund-sig-' + bs58.encode(randomBytes(8));

    const [rtx] = await testSql<[{ id: string }]>`
      INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at)
      VALUES (NULL, 'mainnet-beta', ${refundSig}, 'refund', 'submitted', NOW() - interval '30 sec')
      RETURNING id
    `;
    const [refund] = await testSql<[{ id: string }]>`
      INSERT INTO refunds (settlement_id, merchant_id, destination_wallet, amount_raw, status, transaction_id)
      VALUES (${st!.id}, ${mch!.id}, ${destKp.pubkey}, '10000000', 'submitted', ${rtx!.id})
      RETURNING id
    `;

    const rpc = fixtureRpc();
    const parsedTx: ParsedTransaction = {
      signature: refundSig,
      slot: 100,
      blockTime: Math.floor(Date.now() / 1000),
      err: null,
      instructions: [
        {
          programId: SPL_TOKEN_PROGRAM,
          program: 'spl-token',
          accounts: [merchantAta, destAta, m.pubkey],
          data: '',
          parsed: {
            type: 'transferChecked',
            info: {
              source: merchantAta,
              destination: destAta,
              authority: m.pubkey,
              mint: USDC_MINT,
              tokenAmount: { amount: '10000000', decimals: 6 },
            },
          },
        },
      ],
      innerInstructions: [],
      accountKeys: [m.pubkey, merchantAta, destAta],
      preTokenBalances: [],
      postTokenBalances: [
        { accountIndex: 1, mint: USDC_MINT, owner: m.pubkey, amount: '0', decimals: 6 },
        { accountIndex: 2, mint: USDC_MINT, owner: destKp.pubkey, amount: '10000000', decimals: 6 },
      ],
    };
    rpc.setParsedTransaction(refundSig, parsedTx);

    // Race: fire two reconciles concurrently
    const [r1, r2] = await Promise.all([
      reconcileRefund({ refundId: refund!.id, rpc }),
      reconcileRefund({ refundId: refund!.id, rpc }),
    ]);

    // Exactly one should have changed status
    const changedCount = [r1, r2].filter((r) => r.changed).length;
    expect(changedCount).toBe(1);

    // Exactly one RefundCompleted event emitted
    const [row] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM outbox_events
      WHERE event_type = 'RefundCompleted' AND aggregate_id = ${refund!.id}
    `;
    expect(row!.count).toBe('1');

    const [statusRow] = await testSql<[{ status: string }]>`
      SELECT status FROM refunds WHERE id = ${refund!.id}
    `;
    expect(statusRow!.status).toBe('completed');
  });
});

// =============================================================================
// AUD-008.4 — invoice expiry CAS (paid status not clobbered)
// =============================================================================

describe('AUD-008: expireStaleOnce CAS on invoice UPDATE', () => {
  it('does not overwrite a paid invoice even if it appears as a candidate', async () => {
    // Seed an invoice with status='paid' but expires_at in the past —
    // this simulates the exact race: candidate selected as 'open', but
    // status was updated to 'paid' before the expiry UPDATE fired.
    // The atomic UPDATE re-checks status and skips 'paid'.
    const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
    const _m = makeKp();
    const [mch] = await testSql<[{ id: string }]>`
      INSERT INTO merchants (user_id, name, default_currency, status)
      VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id
    `;
    const [inv] = await testSql<[{ id: string }]>`
      INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at)
      VALUES (${mch!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', '100000000', 'paid', NOW() - interval '5 min')
      RETURNING id
    `;

    const result = await expireStaleOnce();
    void result;

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM invoices WHERE id = ${inv!.id}
    `;
    expect(row!.status).toBe('paid');
  });
});
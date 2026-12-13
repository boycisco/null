import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { createRefundRequest } from '../src/refunds/service.js';
import { seedReference } from '../src/reference/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function makeKp(): { priv: Uint8Array; pubkey: string } {
  const priv = new Uint8Array(randomBytes(32));
  return { priv, pubkey: bs58.encode(ed25519.getPublicKey(priv)) };
}

beforeAll(async () => {
  await seedReference();
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
});

afterAll(async () => {
  await testSql.end();
});

describe('AUD-009: self-refund guard', () => {
  it('rejects a refund whose destination equals the merchant settlement wallet', async () => {
    const merchantKp = makeKp();

    const [u] = await testSql<[{ id: string }]>`
      INSERT INTO users DEFAULT VALUES RETURNING id
    `;
    await testSql`
      INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary)
      VALUES (${u!.id}, 'mainnet-beta', ${merchantKp.pubkey}, NOW(), true)
    `;
    const [m] = await testSql<[{ id: string }]>`
      INSERT INTO merchants (user_id, name, default_currency, status)
      VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id
    `;
    await testSql`
      INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary)
      VALUES (${m!.id}, 'mainnet-beta', ${merchantKp.pubkey}, NOW(), true)
    `;
    const [inv] = await testSql<[{ id: string }]>`
      INSERT INTO invoices
        (merchant_id, amount_minor, currency_code, settlement_asset,
         settlement_mint, settlement_network, settlement_target_raw,
         status, expires_at)
      VALUES
        (${m!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta',
         '100000000', 'paid', NOW() + interval '30 min')
      RETURNING id
    `;
    const [snap] = await testSql<[{ id: string }]>`
      INSERT INTO pricing_snapshots
        (base_asset, quote_currency, rate, provider, freshness_status)
      VALUES ('USDC', 'USD', 1.0, 'test', 'fresh')
      RETURNING id
    `;
    const [tok] = await testSql<[{ id: string }]>`
      SELECT id FROM payment_tokens
      WHERE network = 'mainnet-beta' AND symbol = 'USDC'
      LIMIT 1
    `;
    const [q] = await testSql<[{ id: string }]>`
      INSERT INTO quotes
        (invoice_id, payment_token_id, pricing_snapshot_id,
         input_amount_raw, expected_output_raw, minimum_output_raw,
         status, expires_at)
      VALUES
        (${inv!.id}, ${tok!.id}, ${snap!.id}, '100000000', '100000000',
         '100000000', 'consumed', NOW() - interval '1 hour')
      RETURNING id
    `;
    const [a] = await testSql<[{ id: string }]>`
      INSERT INTO payment_attempts
        (invoice_id, quote_id, customer_wallet, payment_token_id,
         input_amount_raw, minimum_output_raw, status)
      VALUES
        (${inv!.id}, ${q!.id}, ${makeKp().pubkey}, ${tok!.id},
         '100000000', '100000000', 'succeeded')
      RETURNING id
    `;
    const [tx] = await testSql<[{ id: string }]>`
      INSERT INTO blockchain_transactions
        (payment_attempt_id, network, signature, transaction_type,
         status, submitted_at)
      VALUES
        (${a!.id}, 'mainnet-beta', ${'pay-' + bs58.encode(randomBytes(16))},
         'payment', 'finalized', NOW())
      RETURNING id
    `;
    const [s] = await testSql<[{ id: string }]>`
      INSERT INTO settlements
        (invoice_id, payment_attempt_id, transaction_id, merchant_wallet,
         network, settlement_mint, amount_raw, outstanding_before_raw,
         surplus_raw, status, verified_at)
      VALUES
        (${inv!.id}, ${a!.id}, ${tx!.id}, ${merchantKp.pubkey},
         'mainnet-beta', ${USDC_MINT}, '100000000', '100000000', 0,
         'verified', NOW())
      RETURNING id
    `;

    await expect(
      createRefundRequest({
        userId: u!.id,
        settlementId: s!.id,
        destinationWallet: merchantKp.pubkey, // === settlement.merchantWallet
        amountRaw: 10_000_000n,
      }),
    ).rejects.toMatchObject({ code: 'REFUND_TO_SELF' });

    const [row] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM refunds WHERE settlement_id = ${s!.id}
    `;
    expect(row!.count).toBe('0');
  });
});
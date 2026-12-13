import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { config } from '../src/config.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

type Tx = Parameters<Parameters<typeof testSql.begin>[0]>[0];

class Rollback extends Error {
  constructor() {
    super('rollback');
    this.name = 'Rollback';
  }
}

async function withRollback(fn: (tx: Tx) => Promise<void>): Promise<void> {
  try {
    await testSql.begin(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
}

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDC_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const U64_MAX = '18446744073709551615';

async function seed(tx: Tx) {
  await tx`INSERT INTO fiat_currencies (code, name, symbol, decimals) VALUES ('USD', 'US Dollar', '$', 2) ON CONFLICT DO NOTHING`;
  const [currency] = await tx`SELECT * FROM fiat_currencies WHERE code = 'USD'`;

  await tx`INSERT INTO payment_tokens (network, mint_address, token_program, symbol, name, decimals, risk_status) VALUES ('mainnet-beta', ${USDC_MINT}, ${USDC_PROGRAM}, 'USDC', 'USD Coin', 6, 'safe') ON CONFLICT DO NOTHING`;
  const [token] = await tx`SELECT * FROM payment_tokens WHERE network = 'mainnet-beta' AND mint_address = ${USDC_MINT} AND token_program = ${USDC_PROGRAM}`;

  const [user] = await tx`INSERT INTO users (email) VALUES ('schema-test@example.com') RETURNING *`;
  const [merchant] = await tx`INSERT INTO merchants (user_id, name, default_currency) VALUES (${user.id}, 'Test Merchant', 'USD') RETURNING *`;
  const [snapshot] = await tx`INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status) VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING *`;
  const [invoice] = await tx`INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at) VALUES (${merchant.id}, 1000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', 1000, 'open', NOW() + interval '30 minutes') RETURNING *`;
  return { currency, token, user, merchant, snapshot, invoice };
}

async function makeQuote(
  tx: Tx,
  s: { invoice: { id: string }; token: { id: string }; snapshot: { id: string } },
  overrides: { input?: string; expected?: string; minimum?: string } = {},
) {
  const input = overrides.input ?? '1000';
  const expected = overrides.expected ?? '1000';
  const minimum = overrides.minimum ?? '1000';
  const [q] = await tx`INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at) VALUES (${s.invoice.id}, ${s.token.id}, ${s.snapshot.id}, ${input}, ${expected}, ${minimum}, 'active', NOW() + interval '60 seconds') RETURNING *`;
  return q;
}

async function makeAttempt(
  tx: Tx,
  s: { invoice: { id: string }; token: { id: string } },
  quoteId: string,
  status: string,
) {
  const [a] = await tx`INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status) VALUES (${s.invoice.id}, ${quoteId}, 'CustWallet111', ${s.token.id}, 1000, 1000, ${status}) RETURNING *`;
  return a;
}

beforeAll(async () => {
  const [row] = await testSql<[{ n: number }]>`SELECT 1 AS n`;
  expect(row?.n).toBe(1);
});

afterAll(async () => {
  await testSql.end();
});

describe('schema: financial precision', () => {
  it('accepts u64::MAX for settlement_target_raw (NUMERIC(20,0))', async () => {
    await withRollback(async (tx) => {
      const s = await seed(tx);
      await tx`INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at) VALUES (${s.merchant.id}, 1000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', ${U64_MAX}::numeric, 'open', NOW() + interval '30 minutes')`;
      const [row] = await tx`SELECT settlement_target_raw FROM invoices WHERE settlement_target_raw = ${U64_MAX}::numeric`;
      expect(String(row.settlement_target_raw)).toBe(U64_MAX);
    });
  });
});

describe('schema: check constraints', () => {
  it('rejects invoice amount of zero', async () => {
    await withRollback(async (tx) => {
      const s = await seed(tx);
      await expect(
        tx`INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at) VALUES (${s.merchant.id}, 0, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', 1000, 'open', NOW() + interval '30 minutes')`,
      ).rejects.toThrow(/invoices_amount_positive/);
    });
  });

  it('rejects a quote whose minimum output exceeds its expected output', async () => {
    await withRollback(async (tx) => {
      const s = await seed(tx);
      await expect(
        makeQuote(tx, s, { expected: '500', minimum: '1000' }),
      ).rejects.toThrow(/quotes_minimum_le_expected/);
    });
  });

  it('rejects a refund of amount zero', async () => {
    await withRollback(async (tx) => {
      const s = await seed(tx);
      await expect(
        tx`INSERT INTO refunds (settlement_id, merchant_id, destination_wallet, amount_raw, status) VALUES (gen_random_uuid(), ${s.merchant.id}, 'dest', 0, 'pending')`,
      ).rejects.toThrow(/refunds_amount_positive/);
    });
  });
});

describe('schema: unique constraints', () => {
  it('rejects a duplicate idempotency key on the same scope', async () => {
    await withRollback(async (tx) => {
      await tx`INSERT INTO idempotency_keys (scope, key_hash, request_hash, expires_at) VALUES ('create_invoice', 'k1', 'r1', NOW() + interval '1 hour')`;
      await expect(
        tx`INSERT INTO idempotency_keys (scope, key_hash, request_hash, expires_at) VALUES ('create_invoice', 'k1', 'r2', NOW() + interval '1 hour')`,
      ).rejects.toThrow(/idempotency_keys_scope_key_uq/);
    });
  });

  it('rejects the same quote being used for two attempts', async () => {
    await withRollback(async (tx) => {
      const s = await seed(tx);
      const q1 = await makeQuote(tx, s);
      await makeAttempt(tx, s, q1.id, 'preparing');
      await expect(
        makeAttempt(tx, s, q1.id, 'preparing'),
      ).rejects.toThrow(/payment_attempts_quote_uq/);
    });
  });

  it('rejects a duplicate (network, signature) on blockchain_transactions', async () => {
    await withRollback(async (tx) => {
      await tx`INSERT INTO blockchain_transactions (network, signature, transaction_type, status) VALUES ('mainnet-beta', 'sig1', 'payment', 'confirmed')`;
      await expect(
        tx`INSERT INTO blockchain_transactions (network, signature, transaction_type, status) VALUES ('mainnet-beta', 'sig1', 'refund', 'confirmed')`,
      ).rejects.toThrow(/blockchain_transactions_network_signature_uq/);
    });
  });
});

describe('schema: ADR-018 one active attempt per invoice', () => {
  it('rejects a second active attempt on the same invoice', async () => {
    await withRollback(async (tx) => {
      const s = await seed(tx);
      const q1 = await makeQuote(tx, s);
      const q2 = await makeQuote(tx, s);
      await makeAttempt(tx, s, q1.id, 'preparing');
      await expect(
        makeAttempt(tx, s, q2.id, 'awaiting_signature'),
      ).rejects.toThrow(/payment_attempts_one_active_per_invoice_uq/);
    });
  });

  it('allows a new active attempt once the previous one is terminal (succeeded)', async () => {
    await withRollback(async (tx) => {
      const s = await seed(tx);
      const q1 = await makeQuote(tx, s);
      const q2 = await makeQuote(tx, s);
      await makeAttempt(tx, s, q1.id, 'succeeded');
      const ok = await makeAttempt(tx, s, q2.id, 'preparing');
      expect(ok.id).toBeTruthy();
    });
  });

  it('keeps the invoice reserved while the attempt is pending_reconciliation', async () => {
    await withRollback(async (tx) => {
      const s = await seed(tx);
      const q1 = await makeQuote(tx, s);
      const q2 = await makeQuote(tx, s);
      await makeAttempt(tx, s, q1.id, 'pending_reconciliation');
      await expect(
        makeAttempt(tx, s, q2.id, 'preparing'),
      ).rejects.toThrow(/payment_attempts_one_active_per_invoice_uq/);
    });
  });
});

describe('schema: FK integrity', () => {
  it('blocks deleting a user who owns a merchant', async () => {
    await withRollback(async (tx) => {
      const s = await seed(tx);
      await expect(
        tx`DELETE FROM users WHERE id = ${s.user.id}`,
      ).rejects.toThrow(/merchants_user_id_users_id_fk/);
    });
  });

  it('blocks deleting a blockchain transaction referenced by a settlement', async () => {
    await withRollback(async (tx) => {
      const s = await seed(tx);
      const q = await makeQuote(tx, s);
      const a = await makeAttempt(tx, s, q.id, 'confirming');
      const [txRow] = await tx`INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status) VALUES (${a.id}, 'mainnet-beta', 'sig-settle', 'payment', 'confirmed') RETURNING *`;
      await tx`INSERT INTO settlements (invoice_id, payment_attempt_id, transaction_id, merchant_wallet, network, settlement_mint, amount_raw, outstanding_before_raw, surplus_raw, status, verified_at) VALUES (${s.invoice.id}, ${a.id}, ${txRow.id}, 'MerchantWallet111', 'mainnet-beta', ${USDC_MINT}, 1000, 1000, 0, 'verified', NOW())`;
      await expect(
        tx`DELETE FROM blockchain_transactions WHERE id = ${txRow.id}`,
      ).rejects.toThrow(/settlements_transaction_id_blockchain_transactions_id_fk/);
    });
  });
});
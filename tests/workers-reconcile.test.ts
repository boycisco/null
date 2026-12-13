import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import bs58 from 'bs58';
import postgres from 'postgres';
import { config } from '../src/config.js';
import {
  reconcileStaleOnce,
  runReconcileWorker,
} from '../src/workers/reconcile.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import { seedReference } from '../src/reference/service.js';
import { SPL_TOKEN_PROGRAM } from '../src/solana/transfers.js';
import type { ParsedTransaction } from '../src/solana/types.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
  await testSql`TRUNCATE outbox_events`;
}

function randomAddr(): string {
  return bs58.encode(randomBytes(32));
}

async function seedSubmittedAttempt(args: {
  ageSeconds: number;
}): Promise<{
  attemptId: string;
  signature: string;
  merchantWallet: string;
  customerWallet: string;
}> {
  const merchantWallet = randomAddr();
  const customerWallet = randomAddr();

  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${merchantWallet}, NOW(), true)`;
  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${merchantWallet}, NOW(), true)`;

  const [inv] = await testSql<[{ id: string }]>`
    INSERT INTO invoices (
      merchant_id, amount_minor, currency_code, settlement_asset,
      settlement_mint, settlement_network, merchant_settlement_wallet,
      settlement_target_raw, status, expires_at
    )
    VALUES (
      ${m!.id}, 1000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta',
      ${merchantWallet},
      '100000000', 'open', NOW() + interval '30 minutes'
    )
    RETURNING id
  `;

  const [snap] = await testSql<[{ id: string }]>`
    INSERT INTO pricing_snapshots (
      base_asset, quote_currency, rate, provider, freshness_status
    )
    VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id
  `;

  const [tok] = await testSql<[{ id: string }]>`
    SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1
  `;

  const [q] = await testSql<[{ id: string }]>`
    INSERT INTO quotes (
      invoice_id, payment_token_id, pricing_snapshot_id,
      input_amount_raw, expected_output_raw, minimum_output_raw,
      status, expires_at
    )
    VALUES (
      ${inv!.id}, ${tok!.id}, ${snap!.id},
      '100000000', '100000000', '100000000',
      'consumed', NOW() + interval '60 seconds'
    )
    RETURNING id
  `;

  const [a] = await testSql<[{ id: string }]>`
    INSERT INTO payment_attempts (
      invoice_id, quote_id, customer_wallet, payment_token_id,
      input_amount_raw, minimum_output_raw, status
    )
    VALUES (
      ${inv!.id}, ${q!.id}, ${customerWallet}, ${tok!.id},
      '100000000', '100000000', 'submitted'
    )
    RETURNING id
  `;

  const signature = 'sig-' + bs58.encode(randomBytes(24));
  await testSql`
    INSERT INTO blockchain_transactions (
      payment_attempt_id, network, signature, transaction_type,
      status, submitted_at
    )
    VALUES (
      ${a!.id}, 'mainnet-beta', ${signature}, 'payment',
      'submitted',
      NOW() - make_interval(secs => ${args.ageSeconds})
    )
  `;

  return { attemptId: a!.id, signature, merchantWallet, customerWallet };
}

function makeSucceededParsedTx(args: {
  signature: string;
  customerWallet: string;
  merchantWallet: string;
}): ParsedTransaction {
  const customerAta = 'CustAta-' + args.customerWallet.slice(0, 8);
  const merchantAta = 'MercAta-' + args.merchantWallet.slice(0, 8);
  return {
    signature: args.signature,
    slot: 100,
    blockTime: Math.floor(Date.now() / 1000),
    err: null,
    instructions: [
      {
        programId: SPL_TOKEN_PROGRAM,
        program: 'spl-token',
        accounts: [customerAta, merchantAta, args.customerWallet],
        data: '',
        parsed: {
          type: 'transferChecked',
          info: {
            source: customerAta,
            destination: merchantAta,
            authority: args.customerWallet,
            mint: USDC_MINT,
            tokenAmount: { amount: '100000000', decimals: 6 },
          },
        },
      },
    ],
    innerInstructions: [],
    accountKeys: [args.customerWallet, customerAta, merchantAta],
    preTokenBalances: [],
    postTokenBalances: [
      {
        accountIndex: 1,
        mint: USDC_MINT,
        owner: args.customerWallet,
        amount: '0',
        decimals: 6,
      },
      {
        accountIndex: 2,
        mint: USDC_MINT,
        owner: args.merchantWallet,
        amount: '100000000',
        decimals: 6,
      },
    ],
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

describe('reconcile worker - one pass', () => {
  it('reconciles a stale submitted attempt (succeeds)', async () => {
    const seeded = await seedSubmittedAttempt({ ageSeconds: 120 });

    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });
    rpc.setParsedTransaction(
      seeded.signature,
      makeSucceededParsedTx({
        signature: seeded.signature,
        customerWallet: seeded.customerWallet,
        merchantWallet: seeded.merchantWallet,
      }),
    );

    const result = await reconcileStaleOnce({ rpc });
    expect(result.attemptsTried).toBe(1);
    expect(result.attemptsChanged).toBe(1);
    expect(result.errors).toBe(0);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM payment_attempts WHERE id = ${seeded.attemptId}
    `;
    expect(row!.status).toBe('succeeded');
  });

  it('does NOT process fresh attempts (under threshold)', async () => {
    await seedSubmittedAttempt({ ageSeconds: 10 });

    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });

    const result = await reconcileStaleOnce({ rpc });
    expect(result.attemptsTried).toBe(0);
  });

  it('transitions a stale unfinalized attempt to pending_reconciliation', async () => {
    const seeded = await seedSubmittedAttempt({ ageSeconds: 120 });

    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });

    const result = await reconcileStaleOnce({ rpc });
    expect(result.attemptsChanged).toBe(1);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM payment_attempts WHERE id = ${seeded.attemptId}
    `;
    expect(row!.status).toBe('pending_reconciliation');
  });

  it('skips attempts without a blockchain_transaction row (INNER JOIN filter)', async () => {
    const seeded = await seedSubmittedAttempt({ ageSeconds: 120 });

    await testSql`
      DELETE FROM blockchain_transactions
      WHERE payment_attempt_id = ${seeded.attemptId}
    `;

    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });

    const result = await reconcileStaleOnce({ rpc });
    // INNER JOIN means attempt without a tx row is not selected
    expect(result.attemptsTried).toBe(0);
    expect(result.errors).toBe(0);
  });

  it('returns zero counts when nothing is stale', async () => {
    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });
    const result = await reconcileStaleOnce({ rpc });
    expect(result).toEqual({
      attemptsTried: 0,
      attemptsChanged: 0,
      refundsTried: 0,
      refundsChanged: 0,
      errors: 0,
    });
  });
});

describe('reconcile worker - loop', () => {
  it('respects maxIterations', async () => {
    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });
    let iterations = 0;
    await runReconcileWorker({
      rpc,
      pollIntervalMs: 10,
      maxIterations: 3,
      onIteration: () => {
        iterations++;
      },
    });
    expect(iterations).toBe(3);
  });

  it('aborts cleanly on signal', async () => {
    const rpc = new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    });
    const controller = new AbortController();
    controller.abort();

    const start = Date.now();
    await runReconcileWorker({
      rpc,
      pollIntervalMs: 10_000,
      signal: controller.signal,
    });
    expect(Date.now() - start).toBeLessThan(500);
  });
});
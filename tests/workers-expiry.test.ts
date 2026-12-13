import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import bs58 from 'bs58';
import postgres from 'postgres';
import { config } from '../src/config.js';
import {
  expireStaleOnce,
  runExpiryWorker,
} from '../src/workers/expiry.js';
import { seedReference } from '../src/reference/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
  await testSql`TRUNCATE outbox_events`;
}

function randomAddr(): string {
  return bs58.encode(randomBytes(32));
}

async function seedMerchantAndInvoice(args: {
  status: string;
  expiresInSeconds: number;
}): Promise<{ invoiceId: string; merchantId: string }> {
  const merchantWallet = randomAddr();
  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${merchantWallet}, NOW(), true)`;
  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${merchantWallet}, NOW(), true)`;
  const [inv] = await testSql<[{ id: string }]>`
    INSERT INTO invoices (
      merchant_id, amount_minor, currency_code, settlement_asset,
      settlement_mint, settlement_network, settlement_target_raw,
      status, expires_at
    )
    VALUES (
      ${m!.id}, 1000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta',
      '100000000', ${args.status},
      NOW() + make_interval(secs => ${args.expiresInSeconds})
    )
    RETURNING id
  `;
  return { invoiceId: inv!.id, merchantId: m!.id };
}

async function seedAwaitingAttempt(args: {
  invoiceId: string;
  merchantId: string;
  expiresInSeconds: number;
}): Promise<string> {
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
      ${args.invoiceId}, ${tok!.id}, ${snap!.id},
      '100000000', '100000000', '100000000',
      'active', NOW() + interval '60 seconds'
    )
    RETURNING id
  `;
  const [a] = await testSql<[{ id: string }]>`
    INSERT INTO payment_attempts (
      invoice_id, quote_id, customer_wallet, payment_token_id,
      input_amount_raw, minimum_output_raw, status, expires_at
    )
    VALUES (
      ${args.invoiceId}, ${q!.id}, ${randomAddr()}, ${tok!.id},
      '100000000', '100000000', 'awaiting_signature',
      NOW() + make_interval(secs => ${args.expiresInSeconds})
    )
    RETURNING id
  `;
  return a!.id;
}

async function seedRefund(args: {
  status: 'pending' | 'authorized' | 'submitted';
  ageSeconds: number;
}): Promise<string> {
  const merchantWallet = randomAddr();
  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${merchantWallet}, NOW(), true)`;
  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${merchantWallet}, NOW(), true)`;
  const [inv] = await testSql<[{ id: string }]>`
    INSERT INTO invoices (
      merchant_id, amount_minor, currency_code, settlement_asset,
      settlement_mint, settlement_network, settlement_target_raw,
      status, expires_at
    )
    VALUES (
      ${m!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta',
      '100000000', 'paid', NOW() + interval '30 minutes'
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
      ${inv!.id}, ${q!.id}, ${randomAddr()}, ${tok!.id},
      '100000000', '100000000', 'succeeded'
    )
    RETURNING id
  `;
  const [tx] = await testSql<[{ id: string }]>`
    INSERT INTO blockchain_transactions (
      payment_attempt_id, network, signature, transaction_type,
      status, submitted_at, confirmed_at, finalized_at
    )
    VALUES (
      ${a!.id}, 'mainnet-beta',
      ${'pay-' + bs58.encode(randomBytes(24))},
      'payment', 'finalized', NOW(), NOW(), NOW()
    )
    RETURNING id
  `;
  const [s] = await testSql<[{ id: string }]>`
    INSERT INTO settlements (
      invoice_id, payment_attempt_id, transaction_id, merchant_wallet,
      network, settlement_mint, amount_raw, outstanding_before_raw,
      surplus_raw, status, verified_at
    )
    VALUES (
      ${inv!.id}, ${a!.id}, ${tx!.id}, ${merchantWallet},
      'mainnet-beta', ${USDC_MINT}, '100000000', '100000000',
      0, 'verified', NOW()
    )
    RETURNING id
  `;
  const [r] = await testSql<[{ id: string }]>`
    INSERT INTO refunds (
      settlement_id, merchant_id, destination_wallet, amount_raw,
      status, authorized_at, created_at
    )
    VALUES (
      ${s!.id}, ${m!.id}, ${randomAddr()}, '10000000', ${args.status},
      ${args.status === 'pending'
        ? null
        : new Date(Date.now() - args.ageSeconds * 1000)},
      NOW() - make_interval(secs => ${args.ageSeconds})
    )
    RETURNING id
  `;
  return r!.id;
}

beforeAll(async () => {
  await seedReference();
  await cleanState();
});
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

describe('expiry worker - payment attempts', () => {
  it('expires awaiting_signature attempts past expires_at', async () => {
    const { invoiceId, merchantId } = await seedMerchantAndInvoice({
      status: 'open',
      expiresInSeconds: 3600,
    });
    const attemptId = await seedAwaitingAttempt({
      invoiceId,
      merchantId,
      expiresInSeconds: -60,
    });

    const result = await expireStaleOnce();
    expect(result.attemptsExpired).toBe(1);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM payment_attempts WHERE id = ${attemptId}
    `;
    expect(row!.status).toBe('expired');
  });

  it('does NOT expire attempts with future expires_at', async () => {
    const { invoiceId, merchantId } = await seedMerchantAndInvoice({
      status: 'open',
      expiresInSeconds: 3600,
    });
    await seedAwaitingAttempt({
      invoiceId,
      merchantId,
      expiresInSeconds: 3600,
    });

    const result = await expireStaleOnce();
    expect(result.attemptsExpired).toBe(0);
  });
});

describe('expiry worker - invoices', () => {
  it('expires an open invoice past expires_at with no attempts', async () => {
    const { invoiceId } = await seedMerchantAndInvoice({
      status: 'open',
      expiresInSeconds: -60,
    });

    const result = await expireStaleOnce();
    expect(result.invoicesExpired).toBe(1);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM invoices WHERE id = ${invoiceId}
    `;
    expect(row!.status).toBe('expired');
  });

  it('emits InvoiceExpired event for each expired invoice', async () => {
    const { invoiceId } = await seedMerchantAndInvoice({
      status: 'open',
      expiresInSeconds: -60,
    });

    await expireStaleOnce();

    const [ev] = await testSql<[{
      event_type: string;
      aggregate_id: string;
    }]>`
      SELECT event_type, aggregate_id FROM outbox_events
      WHERE event_type = 'InvoiceExpired' AND aggregate_id = ${invoiceId}
    `;
    expect(ev).toBeDefined();
    expect(ev!.event_type).toBe('InvoiceExpired');
  });

  it('does NOT expire an invoice with a submitted attempt (ADR-011)', async () => {
    const { invoiceId } = await seedMerchantAndInvoice({
      status: 'open',
      expiresInSeconds: -60,
    });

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
        ${invoiceId}, ${tok!.id}, ${snap!.id},
        '100000000', '100000000', '100000000',
        'consumed', NOW() + interval '60 seconds'
      )
      RETURNING id
    `;
    await testSql`
      INSERT INTO payment_attempts (
        invoice_id, quote_id, customer_wallet, payment_token_id,
        input_amount_raw, minimum_output_raw, status, expires_at
      )
      VALUES (
        ${invoiceId}, ${q!.id}, ${randomAddr()}, ${tok!.id},
        '100000000', '100000000', 'submitted',
        NOW() + interval '30 minutes'
      )
    `;

    const result = await expireStaleOnce();
    expect(result.invoicesExpired).toBe(0);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM invoices WHERE id = ${invoiceId}
    `;
    expect(row!.status).toBe('open');
  });

  it('does NOT expire a paid invoice', async () => {
    const { invoiceId } = await seedMerchantAndInvoice({
      status: 'paid',
      expiresInSeconds: -60,
    });

    const result = await expireStaleOnce();
    expect(result.invoicesExpired).toBe(0);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM invoices WHERE id = ${invoiceId}
    `;
    expect(row!.status).toBe('paid');
  });
});

describe('expiry worker - refunds', () => {
  it('expires a pending refund older than 7 days', async () => {
    const refundId = await seedRefund({
      status: 'pending',
      ageSeconds: 8 * 24 * 60 * 60,
    });

    const result = await expireStaleOnce();
    expect(result.refundsExpired).toBe(1);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM refunds WHERE id = ${refundId}
    `;
    expect(row!.status).toBe('expired');
  });

  it('does NOT expire a pending refund younger than 7 days', async () => {
    await seedRefund({
      status: 'pending',
      ageSeconds: 6 * 24 * 60 * 60,
    });

    const result = await expireStaleOnce();
    expect(result.refundsExpired).toBe(0);
  });

  it('expires an authorized refund older than 24 hours', async () => {
    const refundId = await seedRefund({
      status: 'authorized',
      ageSeconds: 25 * 60 * 60,
    });

    const result = await expireStaleOnce();
    expect(result.refundsExpired).toBe(1);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM refunds WHERE id = ${refundId}
    `;
    expect(row!.status).toBe('expired');
  });

  it('does NOT expire an authorized refund under 24 hours', async () => {
    await seedRefund({
      status: 'authorized',
      ageSeconds: 23 * 60 * 60,
    });

    const result = await expireStaleOnce();
    expect(result.refundsExpired).toBe(0);
  });
});

describe('expiry worker - loop', () => {
  it('respects maxIterations', async () => {
    let iterations = 0;
    await runExpiryWorker({
      pollIntervalMs: 10,
      maxIterations: 3,
      onIteration: () => {
        iterations++;
      },
    });
    expect(iterations).toBe(3);
  });

  it('aborts cleanly on signal', async () => {
    const controller = new AbortController();
    controller.abort();

    const start = Date.now();
    await runExpiryWorker({
      pollIntervalMs: 10_000,
      signal: controller.signal,
    });
    expect(Date.now() - start).toBeLessThan(500);
  });
});
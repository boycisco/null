import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { config } from '../src/config.js';
import {
  allowedNextStates,
  canTransition,
  isTerminal,
  markAwaitingSignature,
  markConfirming,
  markSucceeded,
  markSubmitted,
  markUnderpaid,
  transition,
  TRANSITIONS,
} from '../src/payments/state-machine.js';
import type { AttemptStatus } from '../src/payments/attempts.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

const ALL_STATES: AttemptStatus[] = [
  'preparing',
  'awaiting_signature',
  'submitted',
  'confirming',
  'pending_reconciliation',
  'succeeded',
  'underpaid',
  'failed',
  'expired',
  'customer_rejected',
  'rejected',
];

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
}

async function makeAttempt(status: AttemptStatus): Promise<string> {
  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${'So11111111111111111111111111111111111111112'}, NOW(), true)`;
  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${'So11111111111111111111111111111111111111112'}, NOW(), true)`;
  const [inv] = await testSql<[{ id: string }]>`INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at) VALUES (${m!.id}, 1000, 'USD', 'USDC', ${'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'}, 'mainnet-beta', 1000, 'open', NOW() + interval '30 minutes') RETURNING id`;
  const [snap] = await testSql<[{ id: string }]>`INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status) VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id`;
  const [tok] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;
  const [q] = await testSql<[{ id: string }]>`INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at) VALUES (${inv!.id}, ${tok!.id}, ${snap!.id}, 1000, 1000, 1000, 'active', NOW() + interval '60 seconds') RETURNING id`;
  const [a] = await testSql<[{ id: string }]>`INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status) VALUES (${inv!.id}, ${q!.id}, ${'CustWallet111'}, ${tok!.id}, 1000, 1000, ${status}) RETURNING id`;
  return a!.id;
}

beforeAll(async () => {
  await testSql`INSERT INTO fiat_currencies (code, name, symbol, decimals) VALUES ('USD', 'US Dollar', '$', 2) ON CONFLICT DO NOTHING`;
  await testSql`INSERT INTO payment_tokens (network, mint_address, token_program, symbol, name, decimals, risk_status) VALUES ('mainnet-beta', ${'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'}, ${'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'}, 'USDC', 'USD Coin', 6, 'safe') ON CONFLICT DO NOTHING`;
  await cleanState();
});
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

// =============================================================================
// Pure-function tests — no DB
// =============================================================================

describe('state machine — matrix', () => {
  it('TRANSITIONS matrix matches canTransition for every (from, to) pair', () => {
    let legal = 0;
    let illegal = 0;
    for (const from of ALL_STATES) {
      for (const to of ALL_STATES) {
        const expected = (TRANSITIONS[from] ?? []).includes(to);
        expect(canTransition(from, to)).toBe(expected);
        if (expected) legal++;
        else illegal++;
      }
    }
    // 18 legal transitions across 11 states (18/103 of the 121 total pairs).
    // Update deliberately when the matrix changes.
    expect(legal).toBe(18);
    expect(illegal).toBe(103);
  });

  it('allowedNextStates matches the matrix for every state', () => {
    for (const from of ALL_STATES) {
      expect(allowedNextStates(from)).toEqual([...(TRANSITIONS[from] ?? [])]);
    }
  });

  it('isTerminal is true only for the 6 terminal states', () => {
    for (const s of ALL_STATES) {
      const expected =
        s === 'succeeded' ||
        s === 'underpaid' ||
        s === 'failed' ||
        s === 'expired' ||
        s === 'customer_rejected' ||
        s === 'rejected';
      expect(isTerminal(s)).toBe(expected);
    }
  });

  it('no terminal state has outgoing transitions', () => {
    for (const s of ALL_STATES) {
      if (isTerminal(s)) expect(TRANSITIONS[s]).toEqual([]);
    }
  });

  it('submitted does not shortcut to succeeded', () => {
    expect(canTransition('submitted', 'succeeded')).toBe(false);
  });

  it('preparing cannot jump to submitted', () => {
    expect(canTransition('preparing', 'submitted')).toBe(false);
  });
});

// =============================================================================
// DB-backed transitions
// =============================================================================

describe('state machine — atomic transitions', () => {
  it('preparing → awaiting_signature succeeds', async () => {
    const id = await makeAttempt('preparing');
    const r = await markAwaitingSignature(id);
    expect(r.status).toBe('awaiting_signature');
    expect(r.id).toBe(id);
  });

  it('preparing → rejected succeeds (backend validation failure)', async () => {
    const id = await makeAttempt('preparing');
    const r = await transition({ attemptId: id, to: 'rejected' });
    expect(r.status).toBe('rejected');
  });

  it('full happy path: preparing → awaiting_signature → submitted → confirming → succeeded', async () => {
    const id = await makeAttempt('preparing');
    expect((await markAwaitingSignature(id)).status).toBe('awaiting_signature');
    expect((await markSubmitted(id)).status).toBe('submitted');
    expect((await markConfirming(id)).status).toBe('confirming');
    expect((await markSucceeded(id)).status).toBe('succeeded');
  });

  it('confirming → underpaid succeeds', async () => {
    const id = await makeAttempt('confirming');
    const r = await markUnderpaid(id);
    expect(r.status).toBe('underpaid');
  });

  it('pending_reconciliation → succeeded succeeds', async () => {
    const id = await makeAttempt('pending_reconciliation');
    const r = await markSucceeded(id);
    expect(r.status).toBe('succeeded');
  });

  it('terminal state cannot transition (succeeded → failed)', async () => {
    const id = await makeAttempt('succeeded');
    await expect(
      transition({ attemptId: id, to: 'failed' }),
    ).rejects.toThrow(/cannot transition attempt from succeeded to failed/);
  });

  it('illegal skip (preparing → succeeded) throws ILLEGAL_TRANSITION', async () => {
    const id = await makeAttempt('preparing');
    await expect(
      transition({ attemptId: id, to: 'succeeded' }),
    ).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
  });

  it('unknown attempt throws NOT_FOUND', async () => {
    await expect(
      transition({
        attemptId: '00000000-0000-0000-0000-000000000000',
        to: 'succeeded',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('attempt expiry from waiting states works', async () => {
    const id = await makeAttempt('awaiting_signature');
    const r = await transition({ attemptId: id, to: 'expired' });
    expect(r.status).toBe('expired');
  });
});

// =============================================================================
// Concurrency
// =============================================================================

describe('state machine — concurrency', () => {
  it('two concurrent callers transitioning from the same state: exactly one wins', async () => {
    const id = await makeAttempt('awaiting_signature');

    const results = await Promise.allSettled([
      markSubmitted(id),
      markSubmitted(id),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]!.status === 'rejected') {
      expect(rejected[0]!.reason).toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    }
  });

  it('two concurrent transitions from the same source to different targets: exactly one wins', async () => {
    const id = await makeAttempt('awaiting_signature');

    const results = await Promise.allSettled([
      markSubmitted(id),
      transition({ attemptId: id, to: 'customer_rejected' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);

    const [row] = await testSql<[{ status: string }]>`SELECT status FROM payment_attempts WHERE id = ${id}`;
    const winningResult = fulfilled[0] as PromiseFulfilledResult<{
      status: string;
    }>;
    expect(row!.status).toBe(winningResult.value.status);
  });
});
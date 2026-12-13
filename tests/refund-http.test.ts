import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import { deriveAta } from '../src/solana/usdc-account.js';
import { SPL_TOKEN_PROGRAM } from '../src/solana/transfers.js';
import type { ParsedTransaction } from '../src/solana/types.js';
import { StaticPriceProvider } from '../src/pricing/static.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;
let fixtureRpc: FixtureSolanaRpc;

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

async function loginAs(kp: { pubkey: string; sign: (m: string) => string }): Promise<string> {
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
  if (verify.statusCode !== 200) {
    throw new Error(`login failed: ${verify.body}`);
  }
  return verify.json().sessionToken;
}

/**
 * Seed a verified settlement owned by `merchantKp`.
 *
 * Key detail: we authenticate `merchantKp` FIRST via the HTTP flow,
 * which creates the user + user_wallets row. Then we link the merchant
 * to THAT userId. This ensures the session token from loginAs returns
 * a request.userId that matches `merchants.userId`, so HTTP route
 * ownership checks succeed.
 */
async function seedVerifiedSettlement(args: {
  merchantKp: { priv: Uint8Array; pubkey: string; sign: (m: string) => string };
  amountRaw: bigint;
}): Promise<{ userId: string; merchantId: string; settlementId: string; merchantToken: string }> {
  const merchantToken = await loginAs(args.merchantKp);

  // Fetch the user_id that loginAs just created for this wallet
  const [uw] = await testSql<[{ user_id: string }]>`
    SELECT user_id FROM user_wallets
    WHERE network = 'mainnet-beta' AND address = ${args.merchantKp.pubkey}
    LIMIT 1
  `;
  if (!uw) throw new Error('user_wallet not found after login');
  const userId = uw.user_id;

  const [m] = await testSql<[{ id: string }]>`
    INSERT INTO merchants (user_id, name, default_currency, status)
    VALUES (${userId}, 'Shop', 'USD', 'active')
    RETURNING id
  `;
  await testSql`
    INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary)
    VALUES (${m!.id}, 'mainnet-beta', ${args.merchantKp.pubkey}, NOW(), true)
  `;

  const [inv] = await testSql<[{ id: string }]>`
    INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at)
    VALUES (${m!.id}, 1000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', ${args.amountRaw.toString()}, 'paid', NOW() + interval '30 minutes')
    RETURNING id
  `;

  const [snap] = await testSql<[{ id: string }]>`
    INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
    VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id
  `;
  const [tok] = await testSql<[{ id: string }]>`
    SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1
  `;

  const [q] = await testSql<[{ id: string }]>`
    INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
    VALUES (${inv!.id}, ${tok!.id}, ${snap!.id}, ${args.amountRaw.toString()}, ${args.amountRaw.toString()}, ${args.amountRaw.toString()}, 'consumed', NOW() + interval '60 seconds')
    RETURNING id
  `;
  const [a] = await testSql<[{ id: string }]>`
    INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status)
    VALUES (${inv!.id}, ${q!.id}, ${makeKeypair().pubkey}, ${tok!.id}, ${args.amountRaw.toString()}, ${args.amountRaw.toString()}, 'succeeded')
    RETURNING id
  `;
  const [tx] = await testSql<[{ id: string }]>`
    INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at, confirmed_at, finalized_at)
    VALUES (${a!.id}, 'mainnet-beta', ${'pay-' + bs58.encode(randomBytes(24))}, 'payment', 'finalized', NOW(), NOW(), NOW())
    RETURNING id
  `;
  const [s] = await testSql<[{ id: string }]>`
    INSERT INTO settlements (invoice_id, payment_attempt_id, transaction_id, merchant_wallet, network, settlement_mint, amount_raw, outstanding_before_raw, surplus_raw, status, verified_at)
    VALUES (${inv!.id}, ${a!.id}, ${tx!.id}, ${args.merchantKp.pubkey}, 'mainnet-beta', ${USDC_MINT}, ${args.amountRaw.toString()}, ${args.amountRaw.toString()}, 0, 'verified', NOW())
    RETURNING id
  `;

  return { userId, merchantId: m!.id, settlementId: s!.id, merchantToken };
}

function signWireTransaction(args: {
  priv: Uint8Array;
  messageBase64: string;
}): { signedBase64: string; signature: string } {
  const unsignedWire = new Uint8Array(Buffer.from(args.messageBase64, 'base64'));
  const sigCount = unsignedWire[0]!;
  if (sigCount !== 1) throw new Error(`expected 1 sig slot, got ${sigCount}`);
  const messageBytes = unsignedWire.slice(65);
  const sig = ed25519.sign(messageBytes, args.priv);
  const signedWire = new Uint8Array(1 + 64 + messageBytes.length);
  signedWire[0] = 1;
  signedWire.set(sig, 1);
  signedWire.set(messageBytes, 65);
  return {
    signedBase64: Buffer.from(signedWire).toString('base64'),
    signature: bs58.encode(sig),
  };
}

function makeRefundParsedTx(args: {
  signature: string;
  merchantWallet: string;
  merchantAta: string;
  destination: string;
  destinationAta: string;
  amountRaw: bigint;
}): ParsedTransaction {
  return {
    signature: args.signature,
    slot: 100,
    blockTime: Math.floor(Date.now() / 1000),
    err: null,
    instructions: [
      {
        programId: SPL_TOKEN_PROGRAM,
        program: 'spl-token',
        accounts: [args.merchantAta, args.destinationAta, args.merchantWallet],
        data: '',
        parsed: {
          type: 'transferChecked',
          info: {
            source: args.merchantAta,
            destination: args.destinationAta,
            authority: args.merchantWallet,
            mint: USDC_MINT,
            tokenAmount: { amount: args.amountRaw.toString(), decimals: 6 },
          },
        },
      },
    ],
    innerInstructions: [],
    accountKeys: [args.merchantWallet, args.merchantAta, args.destinationAta],
    preTokenBalances: [],
    postTokenBalances: [
      { accountIndex: 1, mint: USDC_MINT, owner: args.merchantWallet, amount: '0', decimals: 6 },
      { accountIndex: 2, mint: USDC_MINT, owner: args.destination, amount: args.amountRaw.toString(), decimals: 6 },
    ],
  };
}

beforeAll(async () => {
  await seedReference();
  await cleanState();
  fixtureRpc = new FixtureSolanaRpc({
    blockhash: FIXED_BLOCKHASH,
    lastValidBlockHeight: 250_000_500,
  });
  app = await buildApp({
    logLevel: 'silent',
    provider,
    rpc: fixtureRpc,
    enableLiveSubmission: true,
    checkoutBaseUrl: 'http://test.local',
  });
});

afterEach(async () => {
  await cleanState();
  fixtureRpc.clearParsedTransactions();
  fixtureRpc.sentTransactions.length = 0;
  fixtureRpc.broadcastError = null;
});

afterAll(async () => {
  await app.close();
  await testSql.end();
});

// =============================================================================
// Full end-to-end refund flow
// =============================================================================

describe('refund HTTP - end-to-end', () => {
  it('walks: create → message → authorize → prepare → sign → submit → reconcile → completed', async () => {
    const merchantKp = makeKeypair();
    const destinationKp = makeKeypair();
    const { settlementId, merchantToken } = await seedVerifiedSettlement({
      merchantKp,
      amountRaw: 100_000_000n, // 100 USDC
    });

    // --- Step 1: Check refundable balance ---
    const balance = await app.inject({
      method: 'GET',
      url: `/settlements/${settlementId}/refundable`,
      headers: { authorization: `Bearer ${merchantToken}` },
    });
    expect(balance.statusCode).toBe(200);
    expect(balance.json().available).toBe('100000000');

    // --- Step 2: Create refund request ---
    const create = await app.inject({
      method: 'POST',
      url: `/settlements/${settlementId}/refunds`,
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: {
        destinationWallet: destinationKp.pubkey,
        amountRaw: '10000000', // 10 USDC
      },
    });
    expect(create.statusCode).toBe(201);
    const refund = create.json();
    expect(refund.status).toBe('pending');
    expect(refund.amountRaw).toBe('10000000');
    expect(refund.destinationWallet).toBe(destinationKp.pubkey);

    // --- Step 3: Balance now shows reserved ---
    const balanceAfter = await app.inject({
      method: 'GET',
      url: `/settlements/${settlementId}/refundable`,
      headers: { authorization: `Bearer ${merchantToken}` },
    });
    expect(balanceAfter.json().reserved).toBe('10000000');
    expect(balanceAfter.json().available).toBe('90000000');

    // --- Step 4: Get the authorization message ---
    const msg = await app.inject({
      method: 'GET',
      url: `/refunds/${refund.id}/message`,
      headers: { authorization: `Bearer ${merchantToken}` },
    });
    expect(msg.statusCode).toBe(200);
    expect(msg.json().merchantWallet).toBe(merchantKp.pubkey);

    // --- Step 5: Sign the message and authorize ---
    const authSig = merchantKp.sign(msg.json().message);
    const authorize = await app.inject({
      method: 'POST',
      url: `/refunds/${refund.id}/authorize`,
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: { signatureBase58: authSig },
    });
    expect(authorize.statusCode).toBe(200);
    expect(authorize.json().status).toBe('authorized');

    // --- Step 6: Prepare the refund transaction ---
    const prepare = await app.inject({
      method: 'POST',
      url: `/refunds/${refund.id}/prepare`,
      headers: { authorization: `Bearer ${merchantToken}` },
    });
    expect(prepare.statusCode).toBe(200);
    const plan = prepare.json();
    expect(plan.messageBase64).toBeTruthy();
    expect(plan.summary.feePayer).toBe(merchantKp.pubkey);
    expect(plan.summary.from).toBe(merchantKp.pubkey);
    expect(plan.summary.to).toBe(destinationKp.pubkey);
    expect(plan.summary.amountRaw).toBe('10000000');

    // --- Step 7: Sign the wire transaction ---
    const { signedBase64, signature } = signWireTransaction({
      priv: merchantKp.priv,
      messageBase64: plan.messageBase64,
    });

    // --- Step 8: Submit ---
    const submit = await app.inject({
      method: 'POST',
      url: `/refunds/${refund.id}/submit`,
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: { signedTransactionBase64: signedBase64 },
    });
    expect(submit.statusCode).toBe(202);
    expect(submit.json().broadcast).toBe(true);
    expect(submit.json().replayed).toBe(false);
    expect(fixtureRpc.sentTransactions).toHaveLength(1);

    // --- Step 9: Simulate on-chain finalization ---
    const merchantAta = await deriveAta({ mint: USDC_MINT, owner: merchantKp.pubkey });
    const destAta = await deriveAta({ mint: USDC_MINT, owner: destinationKp.pubkey });
    fixtureRpc.setParsedTransaction(
      signature,
      makeRefundParsedTx({
        signature,
        merchantWallet: merchantKp.pubkey,
        merchantAta,
        destination: destinationKp.pubkey,
        destinationAta: destAta,
        amountRaw: 10_000_000n,
      }),
    );

    // --- Step 10: Poll status (auto-reconciles) ---
    const status = await app.inject({
      method: 'GET',
      url: `/refunds/${refund.id}/status`,
      headers: { authorization: `Bearer ${merchantToken}` },
    });
    expect(status.statusCode).toBe(200);
    const final = status.json().refund;
    expect(final.status).toBe('completed');
    expect(final.completedAt).not.toBeNull();

    // --- Step 11: DB invariant ---
    const [dbRow] = await testSql<[{ status: string; transaction_id: string | null }]>`
      SELECT status, transaction_id FROM refunds WHERE id = ${refund.id}
    `;
    expect(dbRow!.status).toBe('completed');
    expect(dbRow!.transaction_id).not.toBeNull();
  });
});

// =============================================================================
// Validation
// =============================================================================

describe('refund HTTP - validation', () => {
  it('rejects refund over available balance with 409', async () => {
    const merchantKp = makeKeypair();
    const { settlementId, merchantToken } = await seedVerifiedSettlement({
      merchantKp,
      amountRaw: 10_000_000n, // 10 USDC
    });

    const res = await app.inject({
      method: 'POST',
      url: `/settlements/${settlementId}/refunds`,
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: {
        destinationWallet: makeKeypair().pubkey,
        amountRaw: '20000000', // 20 USDC > 10 available
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INSUFFICIENT_REFUNDABLE_BALANCE');
  });

  it('rejects prepare when refund is still pending (not authorized)', async () => {
    const merchantKp = makeKeypair();
    const { settlementId, merchantToken } = await seedVerifiedSettlement({
      merchantKp,
      amountRaw: 100_000_000n,
    });

    const create = await app.inject({
      method: 'POST',
      url: `/settlements/${settlementId}/refunds`,
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: {
        destinationWallet: makeKeypair().pubkey,
        amountRaw: '1000000',
      },
    });
    const refund = create.json();

    const prepare = await app.inject({
      method: 'POST',
      url: `/refunds/${refund.id}/prepare`,
      headers: { authorization: `Bearer ${merchantToken}` },
    });
    expect(prepare.statusCode).toBe(409);
    expect(prepare.json().error.code).toBe('REFUND_NOT_AUTHORIZED');
  });

  it('rejects authorize with wrong signature', async () => {
    const merchantKp = makeKeypair();
    const attackerKp = makeKeypair();
    const { settlementId, merchantToken } = await seedVerifiedSettlement({
      merchantKp,
      amountRaw: 100_000_000n,
    });

    const create = await app.inject({
      method: 'POST',
      url: `/settlements/${settlementId}/refunds`,
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: {
        destinationWallet: makeKeypair().pubkey,
        amountRaw: '1000000',
      },
    });
    const refund = create.json();

    const msg = await app.inject({
      method: 'GET',
      url: `/refunds/${refund.id}/message`,
      headers: { authorization: `Bearer ${merchantToken}` },
    });

    // Sign with attacker's key
    const badSig = attackerKp.sign(msg.json().message);
    const auth = await app.inject({
      method: 'POST',
      url: `/refunds/${refund.id}/authorize`,
      headers: { authorization: `Bearer ${merchantToken}` },
      payload: { signatureBase58: badSig },
    });
    expect(auth.statusCode).toBe(401);
    expect(auth.json().error.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects unauthenticated access', async () => {
    const merchantKp = makeKeypair();
    const { settlementId } = await seedVerifiedSettlement({
      merchantKp,
      amountRaw: 100_000_000n,
    });

    const res = await app.inject({
      method: 'GET',
      url: `/settlements/${settlementId}/refundable`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects another user accessing the settlement', async () => {
    const ownerKp = makeKeypair();
    const outsiderKp = makeKeypair();
    const { settlementId } = await seedVerifiedSettlement({
      merchantKp: ownerKp,
      amountRaw: 100_000_000n,
    });
    const outsiderToken = await loginAs(outsiderKp);

    const res = await app.inject({
      method: 'GET',
      url: `/settlements/${settlementId}/refundable`,
      headers: { authorization: `Bearer ${outsiderToken}` },
    });
    expect(res.statusCode).toBe(404);
  });
});
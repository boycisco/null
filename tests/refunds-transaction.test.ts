import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import {
  address,
  appendTransactionMessageInstruction,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import { getCreateAssociatedTokenIdempotentInstructionAsync, getTransferCheckedInstruction } from '@solana-program/token';
import { config } from '../src/config.js';
import { seedReference } from '../src/reference/service.js';
import { createRefundRequest } from '../src/refunds/service.js';
import { authorizeRefund, buildAuthorizationMessageForRefund } from '../src/refunds/authorization.js';
import { buildRefundTransactionPlan } from '../src/refunds/tx-builder.js';
import { submitRefundTransaction, reconcileRefund } from '../src/refunds/transaction.js';
import { verifyRefundTransaction } from '../src/solana/verify-refund.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import { deriveAta } from '../src/solana/usdc-account.js';
import type { ParsedTransaction } from '../src/solana/types.js';
import { SPL_TOKEN_PROGRAM } from '../src/solana/transfers.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function makeKeypair() {
  const priv = new Uint8Array(randomBytes(32));
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  const sign = (msg: string) =>
    bs58.encode(ed25519.sign(new TextEncoder().encode(msg), priv));
  return { priv, pubkey, sign };
}

function fixtureRpc(): FixtureSolanaRpc {
  return new FixtureSolanaRpc({
    blockhash: FIXED_BLOCKHASH,
    lastValidBlockHeight: 250_000_500,
  });
}

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
}

async function makeAuthorizedRefund(amountRaw = 10_000_000n): Promise<{
  userId: string;
  refundId: string;
  settlementId: string;
  merchantKp: { priv: Uint8Array; pubkey: string; sign: (m: string) => string };
  destination: string;
  messageBase64: string;
}> {
  const merchantKp = makeKeypair();
  const destination = makeKeypair().pubkey;

  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${makeKeypair().pubkey}, NOW(), true)`;

  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${merchantKp.pubkey}, NOW(), true)`;

  const [inv] = await testSql<[{ id: string }]>`
    INSERT INTO invoices (merchant_id, amount_minor, currency_code, settlement_asset, settlement_mint, settlement_network, settlement_target_raw, status, expires_at)
    VALUES (${m!.id}, 10000, 'USD', 'USDC', ${USDC_MINT}, 'mainnet-beta', '100000000', 'paid', NOW() + interval '30 minutes')
    RETURNING id
  `;
  const [snap] = await testSql<[{ id: string }]>`
    INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
    VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id
  `;
  const [tok] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;
  const [q] = await testSql<[{ id: string }]>`
    INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
    VALUES (${inv!.id}, ${tok!.id}, ${snap!.id}, '100000000', '100000000', '100000000', 'consumed', NOW() + interval '60 seconds')
    RETURNING id
  `;
  const [a] = await testSql<[{ id: string }]>`
    INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status)
    VALUES (${inv!.id}, ${q!.id}, ${makeKeypair().pubkey}, ${tok!.id}, '100000000', '100000000', 'succeeded')
    RETURNING id
  `;
  const [tx] = await testSql<[{ id: string }]>`
    INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at, confirmed_at, finalized_at)
    VALUES (${a!.id}, 'mainnet-beta', ${'pay-' + bs58.encode(randomBytes(24))}, 'payment', 'finalized', NOW(), NOW(), NOW())
    RETURNING id
  `;
  const [s] = await testSql<[{ id: string }]>`
    INSERT INTO settlements (invoice_id, payment_attempt_id, transaction_id, merchant_wallet, network, settlement_mint, amount_raw, outstanding_before_raw, surplus_raw, status, verified_at)
    VALUES (${inv!.id}, ${a!.id}, ${tx!.id}, ${merchantKp.pubkey}, 'mainnet-beta', ${USDC_MINT}, '100000000', '100000000', 0, 'verified', NOW())
    RETURNING id
  `;

  const refund = await createRefundRequest({
    userId: u!.id,
    settlementId: s!.id,
    destinationWallet: destination,
    amountRaw,
  });

  const { message } = await buildAuthorizationMessageForRefund({
    userId: u!.id,
    refundId: refund.id,
  });
  const sig = merchantKp.sign(message);
  await authorizeRefund({ userId: u!.id, refundId: refund.id, signatureBase58: sig });

  // AUD-001: prepare the refund so submit has a message hash to bind to.
  const plan = await buildRefundTransactionPlan({
    merchantWallet: merchantKp.pubkey,
    refundDestination: destination,
    usdcMint: USDC_MINT,
    amountRaw,
    decimals: 6,
    network: 'mainnet-beta',
    rpc: fixtureRpc(),
  });
  await testSql`UPDATE refunds SET prepared_message_hash = ${plan.messageHash}, prepared_at = NOW() WHERE id = ${refund.id}`;

  return {
    userId: u!.id,
    refundId: refund.id,
    settlementId: s!.id,
    merchantKp,
    destination,
    messageBase64: plan.messageBase64,
  };
}

async function buildSignedRefundTx(args: {
  merchantPriv: Uint8Array;
  merchantWallet: string;
  destination: string;
  amountRaw: bigint;
}): Promise<{ signedBase64: string; signature: string }> {
  const fromAta = await deriveAta({ mint: USDC_MINT, owner: args.merchantWallet });
  const toAta = await deriveAta({ mint: USDC_MINT, owner: args.destination });

  const createAtaIx = await getCreateAssociatedTokenIdempotentInstructionAsync({
    payer: createNoopSigner(address(args.merchantWallet)),
    owner: address(args.destination),
    mint: address(USDC_MINT),
  });
  const transferIx = getTransferCheckedInstruction({
    source: address(fromAta),
    mint: address(USDC_MINT),
    destination: address(toAta),
    authority: address(args.merchantWallet),
    amount: args.amountRaw,
    decimals: 6,
  });

  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(args.merchantWallet), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: FIXED_BLOCKHASH as never, lastValidBlockHeight: 250_000_500n },
        m,
      ),
    (m) => appendTransactionMessageInstruction(createAtaIx, m),
    (m) => appendTransactionMessageInstruction(transferIx, m),
  );

  const unsignedTx = compileTransaction(message);
  const msgBytes = new Uint8Array(unsignedTx.messageBytes);
  const sig = ed25519.sign(msgBytes, args.merchantPriv);
  const signedTx = {
    ...unsignedTx,
    signatures: { [args.merchantWallet]: sig },
  } as never;
  const wireBytes = getTransactionEncoder().encode(signedTx);
  void getTransactionDecoder;
  return {
    signedBase64: Buffer.from(wireBytes).toString('base64'),
    signature: bs58.encode(sig),
  };
}

async function signPreparedRefundMessage(args: {
  messageBase64: string;
  signerPriv: Uint8Array;
  signerWallet: string;
}): Promise<{ signedBase64: string; signature: string }> {
  const wireBytes = Buffer.from(args.messageBase64, 'base64');
  const tx = getTransactionDecoder().decode(new Uint8Array(wireBytes));
  const msgBytes = new Uint8Array(tx.messageBytes);
  const sig = ed25519.sign(msgBytes, args.signerPriv);
  const signature = bs58.encode(sig);
  const signedTx = {
    ...tx,
    signatures: { [args.signerWallet]: sig },
  } as never;
  const signedWire = getTransactionEncoder().encode(signedTx);
  return {
    signedBase64: Buffer.from(signedWire).toString('base64'),
    signature,
  };
}

function makeParsedRefundTx(args: {
  signature: string;
  merchantWallet: string;
  merchantAta: string;
  destination: string;
  destinationAta: string;
  amountRaw: bigint;
  err?: unknown;
}): ParsedTransaction {
  return {
    signature: args.signature,
    slot: 42,
    blockTime: Math.floor(Date.now() / 1000),
    err: args.err ?? null,
    instructions: [{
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
    }],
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
});
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

// =============================================================================
// buildRefundTransactionPlan
// =============================================================================

describe('refunds - buildRefundTransactionPlan', () => {
  it('returns a non-empty base64 message with correct summary', async () => {
    const merchantKp = makeKeypair();
    const destination = makeKeypair().pubkey;
    const plan = await buildRefundTransactionPlan({
      merchantWallet: merchantKp.pubkey,
      refundDestination: destination,
      usdcMint: USDC_MINT,
      amountRaw: 10_000_000n,
      decimals: 6,
      network: 'mainnet-beta',
      rpc: fixtureRpc(),
    });

    expect(plan.messageBase64).toBeTruthy();
    expect(plan.summary.from).toBe(merchantKp.pubkey);
    expect(plan.summary.to).toBe(destination);
    expect(plan.summary.feePayer).toBe(merchantKp.pubkey);
    expect(plan.summary.amountRaw).toBe('10000000');
    expect(plan.summary.ataCreatePayer).toBe(merchantKp.pubkey);
  });

  it('rejects non-positive amount', async () => {
    const merchantKp = makeKeypair();
    await expect(
      buildRefundTransactionPlan({
        merchantWallet: merchantKp.pubkey,
        refundDestination: makeKeypair().pubkey,
        usdcMint: USDC_MINT,
        amountRaw: 0n,
        decimals: 6,
        network: 'mainnet-beta',
        rpc: fixtureRpc(),
      }),
    ).rejects.toThrow(/positive/);
  });
});

// =============================================================================
// submitRefundTransaction — happy path
// =============================================================================

describe('refunds - submitRefundTransaction happy path', () => {
  it('accepts a signed refund, transitions authorized → submitted', async () => {
    const refund = await makeAuthorizedRefund(10_000_000n);
    const { signedBase64 } = await signPreparedRefundMessage({
      messageBase64: refund.messageBase64,
      signerPriv: refund.merchantKp.priv,
      signerWallet: refund.merchantKp.pubkey,
    });

    const rpc = fixtureRpc();
    const result = await submitRefundTransaction({
      userId: refund.userId,
      refundId: refund.refundId,
      signedTransactionBase64: signedBase64,
      rpc,
      enableLiveSubmission: true,
    });

    expect(result.broadcast).toBe(true);
    expect(result.replayed).toBe(false);
    expect(rpc.sentTransactions).toHaveLength(1);

    const [row] = await testSql<[{ status: string; transaction_id: string | null }]>`
      SELECT status, transaction_id FROM refunds WHERE id = ${refund.refundId}
    `;
    expect(row!.status).toBe('submitted');
    expect(row!.transaction_id).not.toBeNull();
  });

  it('is idempotent on replay', async () => {
    const refund = await makeAuthorizedRefund(10_000_000n);
    const { signedBase64 } = await signPreparedRefundMessage({
      messageBase64: refund.messageBase64,
      signerPriv: refund.merchantKp.priv,
      signerWallet: refund.merchantKp.pubkey,
    });
    const rpc = fixtureRpc();

    const first = await submitRefundTransaction({
      userId: refund.userId, refundId: refund.refundId,
      signedTransactionBase64: signedBase64,
      rpc, enableLiveSubmission: true,
    });
    expect(first.replayed).toBe(false);

    const second = await submitRefundTransaction({
      userId: refund.userId, refundId: refund.refundId,
      signedTransactionBase64: signedBase64,
      rpc, enableLiveSubmission: true,
    });
    expect(second.replayed).toBe(true);
  });

  it('returns broadcast=false on RPC failure but still accepts', async () => {
    const refund = await makeAuthorizedRefund(10_000_000n);
    const { signedBase64 } = await signPreparedRefundMessage({
      messageBase64: refund.messageBase64,
      signerPriv: refund.merchantKp.priv,
      signerWallet: refund.merchantKp.pubkey,
    });
    const rpc = fixtureRpc();
    rpc.broadcastError = new Error('simulated failure');

    const result = await submitRefundTransaction({
      userId: refund.userId, refundId: refund.refundId,
      signedTransactionBase64: signedBase64,
      rpc, enableLiveSubmission: true,
    });
    expect(result.broadcast).toBe(false);

    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM refunds WHERE id = ${refund.refundId}
    `;
    expect(row!.status).toBe('submitted');
  });
});

// =============================================================================
// submitRefundTransaction — validation
// =============================================================================

describe('refunds - submitRefundTransaction validation', () => {
  it('rejects when fee payer is not the merchant wallet', async () => {
    const refund = await makeAuthorizedRefund(10_000_000n);
    // Sign with a completely different keypair
    const wrongKp = makeKeypair();
    const { signedBase64 } = await buildSignedRefundTx({
      merchantPriv: wrongKp.priv,
      merchantWallet: wrongKp.pubkey,
      destination: refund.destination,
      amountRaw: 10_000_000n,
    });

    await expect(
      submitRefundTransaction({
        userId: refund.userId, refundId: refund.refundId,
        signedTransactionBase64: signedBase64,
        rpc: fixtureRpc(), enableLiveSubmission: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_SIGNATURE' });
  });

  it('rejects when live submission disabled', async () => {
    const refund = await makeAuthorizedRefund(10_000_000n);
    const { signedBase64 } = await signPreparedRefundMessage({
      messageBase64: refund.messageBase64,
      signerPriv: refund.merchantKp.priv,
      signerWallet: refund.merchantKp.pubkey,
    });

    await expect(
      submitRefundTransaction({
        userId: refund.userId, refundId: refund.refundId,
        signedTransactionBase64: signedBase64,
        rpc: fixtureRpc(), enableLiveSubmission: false,
      }),
    ).rejects.toMatchObject({ code: 'LIVE_SUBMISSION_DISABLED' });
  });

  it('rejects when refund is not authorized', async () => {
    const refund = await makeAuthorizedRefund(10_000_000n);
    await testSql`UPDATE refunds SET status = 'pending' WHERE id = ${refund.refundId}`;

    const { signedBase64 } = await signPreparedRefundMessage({
      messageBase64: refund.messageBase64,
      signerPriv: refund.merchantKp.priv,
      signerWallet: refund.merchantKp.pubkey,
    });

    await expect(
      submitRefundTransaction({
        userId: refund.userId, refundId: refund.refundId,
        signedTransactionBase64: signedBase64,
        rpc: fixtureRpc(), enableLiveSubmission: true,
      }),
    ).rejects.toMatchObject({ code: 'REFUND_NOT_AUTHORIZED' });
  });
});

// =============================================================================
// reconcileRefund
// =============================================================================

describe('refunds - reconcileRefund', () => {
  it('marks refund completed on a valid finalized transfer', async () => {
    const refund = await makeAuthorizedRefund(10_000_000n);
    const { signedBase64, signature } = await signPreparedRefundMessage({
      messageBase64: refund.messageBase64,
      signerPriv: refund.merchantKp.priv,
      signerWallet: refund.merchantKp.pubkey,
    });
    const rpc = fixtureRpc();
    await submitRefundTransaction({
      userId: refund.userId, refundId: refund.refundId,
      signedTransactionBase64: signedBase64,
      rpc, enableLiveSubmission: true,
    });

    const merchantAta = await deriveAta({ mint: USDC_MINT, owner: refund.merchantKp.pubkey });
    const destAta = await deriveAta({ mint: USDC_MINT, owner: refund.destination });
    rpc.setParsedTransaction(
      signature,
      makeParsedRefundTx({
        signature,
        merchantWallet: refund.merchantKp.pubkey,
        merchantAta,
        destination: refund.destination,
        destinationAta: destAta,
        amountRaw: 10_000_000n,
      }),
    );

    const result = await reconcileRefund({ refundId: refund.refundId, rpc });
    expect(result.status).toBe('completed');

    const [row] = await testSql<[{ status: string; completed_at: Date | null }]>`
      SELECT status, completed_at FROM refunds WHERE id = ${refund.refundId}
    `;
    expect(row!.status).toBe('completed');
    expect(row!.completed_at).not.toBeNull();
  });

  it('marks refund failed on a failed on-chain tx', async () => {
    const refund = await makeAuthorizedRefund(10_000_000n);
    const { signedBase64, signature } = await signPreparedRefundMessage({
      messageBase64: refund.messageBase64,
      signerPriv: refund.merchantKp.priv,
      signerWallet: refund.merchantKp.pubkey,
    });
    const rpc = fixtureRpc();
    await submitRefundTransaction({
      userId: refund.userId, refundId: refund.refundId,
      signedTransactionBase64: signedBase64,
      rpc, enableLiveSubmission: true,
    });

    const merchantAta = await deriveAta({ mint: USDC_MINT, owner: refund.merchantKp.pubkey });
    const destAta = await deriveAta({ mint: USDC_MINT, owner: refund.destination });
    rpc.setParsedTransaction(
      signature,
      makeParsedRefundTx({
        signature,
        merchantWallet: refund.merchantKp.pubkey,
        merchantAta,
        destination: refund.destination,
        destinationAta: destAta,
        amountRaw: 10_000_000n,
        err: { InstructionError: [0, { Custom: 1 }] },
      }),
    );

    const result = await reconcileRefund({ refundId: refund.refundId, rpc });
    expect(result.status).toBe('failed');
  });

  it('stays submitted when tx is not yet finalized', async () => {
    const refund = await makeAuthorizedRefund(10_000_000n);
    const { signedBase64 } = await signPreparedRefundMessage({
      messageBase64: refund.messageBase64,
      signerPriv: refund.merchantKp.priv,
      signerWallet: refund.merchantKp.pubkey,
    });
    const rpc = fixtureRpc();
    await submitRefundTransaction({
      userId: refund.userId, refundId: refund.refundId,
      signedTransactionBase64: signedBase64,
      rpc, enableLiveSubmission: true,
    });

    const result = await reconcileRefund({ refundId: refund.refundId, rpc });
    expect(result.status).toBe('submitted');
    expect(result.changed).toBe(false);
  });

  it('marks completed refunds as no-op on repeat reconcile', async () => {
    const refund = await makeAuthorizedRefund(10_000_000n);
    await testSql`UPDATE refunds SET status = 'completed', completed_at = NOW() WHERE id = ${refund.refundId}`;

    const result = await reconcileRefund({ refundId: refund.refundId, rpc: fixtureRpc() });
    expect(result.status).toBe('completed');
    expect(result.changed).toBe(false);
  });
});

// =============================================================================
// verifyRefundTransaction — pure function tests
// =============================================================================

describe('refunds - verifyRefundTransaction', () => {
  it('rejects a transfer from the wrong source', () => {
    const attackerAta = 'AttackerAta';
    const tx = makeParsedRefundTx({
      signature: 'sig1',
      merchantWallet: 'AttackerWallet', // wrong source
      merchantAta: attackerAta,
      destination: 'Dest',
      destinationAta: 'DestAta',
      amountRaw: 1000n,
    });

    const result = verifyRefundTransaction({
      tx,
      expectedMint: USDC_MINT,
      expectedSourceWallet: 'RealMerchant', // what we expected
      expectedDestinationWallet: 'Dest',
      minimumAmountRaw: 1000n,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('SOURCE_MISMATCH');
  });

  it('rejects an underpaid refund', () => {
    const merchantWallet = 'Merchant';
    const tx = makeParsedRefundTx({
      signature: 'sig2',
      merchantWallet,
      merchantAta: 'MercAta',
      destination: 'Dest',
      destinationAta: 'DestAta',
      amountRaw: 500n, // less than required
    });

    const result = verifyRefundTransaction({
      tx,
      expectedMint: USDC_MINT,
      expectedSourceWallet: merchantWallet,
      expectedDestinationWallet: 'Dest',
      minimumAmountRaw: 1000n,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('INSUFFICIENT_AMOUNT');
  });
});
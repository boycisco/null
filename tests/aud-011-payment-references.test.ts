import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import {
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from '@solana/kit';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createInvoice } from '../src/invoices/service.js';
import { reconcileAttempt } from '../src/payments/reconcile.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import { deriveAta } from '../src/solana/usdc-account.js';
import { verifyPayment } from '../src/solana/verify.js';
import { StaticSwapProvider } from '../src/swaps/static.js';
import type { ParsedTransaction } from '../src/solana/types.js';
import { SPL_TOKEN_PROGRAM } from '../src/solana/transfers.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_MINT = 'So11111111111111111111111111111111111111112';

const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;
let fixtureRpc: FixtureSolanaRpc;

let seed = 100;
function makeKp(): { priv: Uint8Array; pubkey: string } {
  seed++;
  const priv = new Uint8Array(32).fill(seed);
  return { priv, pubkey: bs58.encode(ed25519.getPublicKey(priv)) };
}

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots, idempotency_keys CASCADE`;
}

async function getUsdcTokenId(): Promise<string> {
  const [row] = await testSql<[{ id: string }]>`
    SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1
  `;
  return row!.id;
}

async function getSolTokenId(): Promise<string> {
  const [row] = await testSql<[{ id: string }]>`
    SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'SOL' LIMIT 1
  `;
  return row!.id;
}

interface MerchantSetup {
  merchantWallet: string;
  invoiceId: string;
  paymentLinkToken: string;
}

async function setupMerchantWithInvoice(): Promise<MerchantSetup> {
  const merchantKp = makeKp();
  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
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
  const { invoice, paymentLinkToken } = await createInvoice({
    userId: u!.id,
    merchantId: m!.id,
    amountMinor: 10000n,
    provider,
  });
  return {
    merchantWallet: merchantKp.pubkey,
    invoiceId: invoice.id,
    paymentLinkToken,
  };
}

interface AttemptWithToken {
  attemptId: string;
  accessToken: string;
  customerKp: { priv: Uint8Array; pubkey: string };
  invoiceId: string;
  paymentLinkToken: string;
}

async function createAttemptForToken(tokenId: string): Promise<AttemptWithToken> {
  const s = await setupMerchantWithInvoice();
  const quote = (
    await app.inject({
      method: 'POST',
      url: `/pay/${s.paymentLinkToken}/quote`,
      payload: { paymentTokenId: tokenId },
    })
  ).json();
  const customerKp = makeKp();
  const attemptRes = (
    await app.inject({
      method: 'POST',
      url: `/pay/${s.paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: customerKp.pubkey },
    })
  ).json();
  return {
    attemptId: attemptRes.attempt.id,
    accessToken: attemptRes.accessToken,
    customerKp,
    invoiceId: s.invoiceId,
    paymentLinkToken: s.paymentLinkToken,
  };
}

function makeParsedUsdcTx(args: {
  signature: string;
  customerWallet: string;
  customerAta: string;
  merchantWallet: string;
  merchantAta: string;
  amountRaw: bigint;
  reference?: string;
  err?: unknown;
}): ParsedTransaction {
  const accountKeys = [
    args.customerWallet,
    args.customerAta,
    args.merchantAta,
  ];
  if (args.reference) accountKeys.push(args.reference);
  return {
    signature: args.signature,
    slot: 250_000_000,
    blockTime: Math.floor(Date.now() / 1000),
    err: args.err ?? null,
    instructions: [
      {
        programId: SPL_TOKEN_PROGRAM,
        program: 'spl-token',
        accounts: [args.customerAta, args.merchantAta, args.customerWallet],
        data: '',
        parsed: {
          type: 'transferChecked',
          info: {
            source: args.customerAta,
            destination: args.merchantAta,
            authority: args.customerWallet,
            mint: USDC_MINT,
            tokenAmount: { amount: args.amountRaw.toString(), decimals: 6 },
          },
        },
      },
    ],
    innerInstructions: [],
    accountKeys,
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
        amount: args.amountRaw.toString(),
        decimals: 6,
      },
    ],
  };
}

function decodeMessageAccountKeys(messageBase64: string): readonly string[] {
  const wire = Buffer.from(messageBase64, 'base64');
  const tx = getTransactionDecoder().decode(new Uint8Array(wire));
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  return (msg as unknown as { staticAccounts: readonly string[] }).staticAccounts;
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
    swapProvider: new StaticSwapProvider({
      inputMint: SOL_MINT,
      outputMint: USDC_MINT,
      inAmount: 5_000_000_000n,
      outAmount: 100_000_000n,
      otherAmountThreshold: 100_000_000n,
      slippageBps: 50,
    }),
    enableLiveSubmission: true,
  });
});
afterEach(async () => {
  await cleanState();
  fixtureRpc.sentTransactions.length = 0;
  fixtureRpc.broadcastError = null;
});
afterAll(async () => {
  await app.close();
  await testSql.end();
});

// =============================================================================
// Reference generation
// =============================================================================

describe('AUD-011: reference generation', () => {
  it('createPaymentAttempt writes a payment_references row', async () => {
    const usdcId = await getUsdcTokenId();
    const attempt = await createAttemptForToken(usdcId);

    const [row] = await testSql<
      [{ reference_address: string; reference_type: string; network: string }]
    >`
      SELECT reference_address, reference_type, network
      FROM payment_references
      WHERE payment_attempt_id = ${attempt.attemptId}
    `;
    expect(row).toBeDefined();
    expect(row!.reference_address).toBeTruthy();
    expect(row!.reference_type).toBe('solana-pay');
    expect(row!.network).toBe('mainnet-beta');
  });
});

// =============================================================================
// Reference inclusion in prepared transactions
// =============================================================================

describe('AUD-011: reference inclusion', () => {
  it('prepared direct-transfer message includes the reference in account keys', async () => {
    const usdcId = await getUsdcTokenId();
    const attempt = await createAttemptForToken(usdcId);

    const prepare = await app.inject({
      method: 'POST',
      url: `/pay/${attempt.paymentLinkToken}/attempt/${attempt.attemptId}/prepare`,
      headers: { authorization: `Bearer ${attempt.accessToken}` },
    });
    expect(prepare.statusCode).toBe(200);
    const { messageBase64 } = prepare.json();
    const accountKeys = decodeMessageAccountKeys(messageBase64);

    const [refRow] = await testSql<[{ reference_address: string }]>`
      SELECT reference_address FROM payment_references
      WHERE payment_attempt_id = ${attempt.attemptId}
    `;
    expect(accountKeys).toContain(refRow!.reference_address);
  });

  it('prepared swap message includes the reference in account keys', async () => {
    const solId = await getSolTokenId();
    const attempt = await createAttemptForToken(solId);

    const prepare = await app.inject({
      method: 'POST',
      url: `/pay/${attempt.paymentLinkToken}/attempt/${attempt.attemptId}/prepare`,
      headers: { authorization: `Bearer ${attempt.accessToken}` },
    });
    expect(prepare.statusCode).toBe(200);
    const { messageBase64 } = prepare.json();
    const accountKeys = decodeMessageAccountKeys(messageBase64);

    const [refRow] = await testSql<[{ reference_address: string }]>`
      SELECT reference_address FROM payment_references
      WHERE payment_attempt_id = ${attempt.attemptId}
    `;
    expect(accountKeys).toContain(refRow!.reference_address);
  });
});

  it('REGRESSION: reference is carried by a System Program instruction, not Memo', async () => {
    const usdcId = await getUsdcTokenId();
    const attempt = await createAttemptForToken(usdcId);

    const prepare = await app.inject({
      method: 'POST',
      url: `/pay/${attempt.paymentLinkToken}/attempt/${attempt.attemptId}/prepare`,
      headers: { authorization: `Bearer ${attempt.accessToken}` },
    });
    expect(prepare.statusCode).toBe(200);
    const { messageBase64 } = prepare.json();

    const { getTransactionDecoder, getCompiledTransactionMessageDecoder } =
      await import('@solana/kit');
    const wire = new Uint8Array(Buffer.from(messageBase64, 'base64'));
    const tx = getTransactionDecoder().decode(wire);
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    const msgTyped = msg as unknown as {
      staticAccounts: readonly string[];
      instructions: readonly {
        programAddressIndex: number;
        accountKeyIndexes: readonly number[];
        data: Uint8Array;
      }[];
    };

    // The reference must be carried by a System Program (11111...) no-op
    // instruction. The audit's original AUD-011 implementation used Memo,
    // which fails on-chain because the Memo program requires all its
    // accounts to be signers.
    const refRow = await testSql<[{ reference_address: string }]>`
      SELECT reference_address FROM payment_references
      WHERE payment_attempt_id = ${attempt.attemptId}`;
    const refAddr = refRow[0]!.reference_address;
    const refIdx = msgTyped.staticAccounts.indexOf(refAddr);
    expect(refIdx).toBeGreaterThanOrEqual(0);

    // Find all instruction program IDs
    const programIds = msgTyped.instructions.map(
      (ix) => msgTyped.staticAccounts[ix.programAddressIndex],
    );
    // No Memo instruction anywhere
    expect(programIds).not.toContain('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
    // At least one System Program instruction references the reference
    // @solana/kit v8 exposes instruction account indices as
    // `accountIndices` (older versions used `accountKeyIndexes`). Handle
    // both shapes so this test survives a Kit upgrade.
    type IxLike = {
      programAddressIndex: number;
      accountIndices?: readonly number[];
      accountKeyIndexes?: readonly number[];
      data: Uint8Array;
    };
    const getIxAccountIndices = (ix: IxLike): readonly number[] =>
      ix.accountIndices ?? ix.accountKeyIndexes ?? [];

    const systemIxs = (msgTyped.instructions as readonly IxLike[]).filter(
      (ix) =>
        msgTyped.staticAccounts[ix.programAddressIndex] ===
        '11111111111111111111111111111111',
    );
    const carriesReference = systemIxs.some((ix) =>
      getIxAccountIndices(ix).includes(refIdx),
    );
    expect(carriesReference).toBe(true);

    // Additional semantic assertion: the no-op must be a
    // SystemProgram::Transfer instruction with amount 0. Wire format:
    // byte[0..4] = u32 discriminator (2 = Transfer), byte[4..12] = u64
    // lamports (all 0). This guarantees the instruction cannot move
    // funds — it exists purely to carry the reference in account keys.
    const isTransferZero = systemIxs.some((ix) => {
      const d = ix.data;
      if (d.length !== 12 || d[0] !== 2) return false;
      for (let i = 4; i < 12; i++) if (d[i] !== 0) return false;
      return true;
    });
    expect(isTransferZero).toBe(true);
  });

// =============================================================================
// verifyPayment reference checks (pure)
// =============================================================================

describe('AUD-011: verifyPayment reference checks', () => {
  it('fails REFERENCE_MISSING when tx lacks the expected reference', () => {
    const tx = makeParsedUsdcTx({
      signature: 'no-ref',
      customerWallet: 'Customer111',
      customerAta: 'CustomerAta111',
      merchantWallet: 'Merchant111',
      merchantAta: 'MerchantAta111',
      amountRaw: 5_000_000n,
    });
    const result = verifyPayment({
      tx,
      expectedMint: USDC_MINT,
      expectedMerchantWallet: 'Merchant111',
      expectedMerchantAta: 'MerchantAta111',
      minimumOutputRaw: 5_000_000n,
      expectedReference: 'RefPubkey111111111111111111111111111111',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('REFERENCE_MISSING');
  });

  it('passes when tx includes the expected reference', () => {
    const REFERENCE = 'RefPubkey111111111111111111111111111111';
    const tx = makeParsedUsdcTx({
      signature: 'with-ref',
      customerWallet: 'Customer111',
      customerAta: 'CustomerAta111',
      merchantWallet: 'Merchant111',
      merchantAta: 'MerchantAta111',
      amountRaw: 5_000_000n,
      reference: REFERENCE,
    });
    const result = verifyPayment({
      tx,
      expectedMint: USDC_MINT,
      expectedMerchantWallet: 'Merchant111',
      expectedMerchantAta: 'MerchantAta111',
      minimumOutputRaw: 5_000_000n,
      expectedReference: REFERENCE,
    });
    expect(result.ok).toBe(true);
  });

  it('skips reference check when expectedReference is undefined (backward compat)', () => {
    const tx = makeParsedUsdcTx({
      signature: 'no-check',
      customerWallet: 'Customer111',
      customerAta: 'CustomerAta111',
      merchantWallet: 'Merchant111',
      merchantAta: 'MerchantAta111',
      amountRaw: 5_000_000n,
      // no reference, and no expectedReference — should still pass
    });
    const result = verifyPayment({
      tx,
      expectedMint: USDC_MINT,
      expectedMerchantWallet: 'Merchant111',
      expectedMerchantAta: 'MerchantAta111',
      minimumOutputRaw: 5_000_000n,
    });
    expect(result.ok).toBe(true);
  });
});

// =============================================================================
// End-to-end: attack rejection + legitimate flow
// =============================================================================

describe('AUD-011: reconciliation enforces reference', () => {
  it('ATTACK: reconcile rejects a finalized tx that lacks the reference', async () => {
    const usdcId = await getUsdcTokenId();
    const attempt = await createAttemptForToken(usdcId);

    const [refRow] = await testSql<[{ reference_address: string }]>`
      SELECT reference_address FROM payment_references
      WHERE payment_attempt_id = ${attempt.attemptId}
    `;
    expect(refRow).toBeDefined();

    // Simulate the customer having submitted a tx (any tx with any signature).
    const signature = 'attacker-sig-' + bs58.encode(randomBytes(8));
    await testSql`
      UPDATE payment_attempts SET status = 'submitted' WHERE id = ${attempt.attemptId}
    `;
    await testSql`
      INSERT INTO blockchain_transactions
        (payment_attempt_id, network, signature, transaction_type, status, submitted_at)
      VALUES
        (${attempt.attemptId}, 'mainnet-beta', ${signature}, 'payment', 'submitted', NOW())
    `;

    // The finalized on-chain tx looks like a USDC transfer to the merchant,
    // but it does NOT include the payment reference. Pre-AUD-011 that would
    // have been accepted; post-AUD-011 it must be rejected as suspicious.
    const customerAta = await deriveAta({ mint: USDC_MINT, owner: attempt.customerKp.pubkey });
    const [setup] = await testSql<[{ merchant_wallet: string }]>`
      SELECT merchant_settlement_wallet AS merchant_wallet
      FROM invoices WHERE id = ${attempt.invoiceId}
    `;
    const merchantAta = await deriveAta({ mint: USDC_MINT, owner: setup!.merchant_wallet });
    fixtureRpc.setParsedTransaction(
      signature,
      makeParsedUsdcTx({
        signature,
        customerWallet: attempt.customerKp.pubkey,
        customerAta,
        merchantWallet: setup!.merchant_wallet,
        merchantAta,
        amountRaw: 100_000_000n,
        // no `reference` — this is the attack
      }),
    );

    const result = await reconcileAttempt({ attemptId: attempt.attemptId, rpc: fixtureRpc });
    expect(result.changed).toBe(true);
    expect(result.status).toBe('pending_reconciliation');
    expect(result.reason).toBe('REFERENCE_MISSING');

    const [settlementCount] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM settlements
      WHERE payment_attempt_id = ${attempt.attemptId}
    `;
    expect(settlementCount!.count).toBe('0');
  });

  it('E2E: legit tx with reference settles correctly', async () => {
    const usdcId = await getUsdcTokenId();
    const attempt = await createAttemptForToken(usdcId);

    const [refRow] = await testSql<[{ reference_address: string }]>`
      SELECT reference_address FROM payment_references
      WHERE payment_attempt_id = ${attempt.attemptId}
    `;

    const signature = 'legit-sig-' + bs58.encode(randomBytes(8));
    await testSql`
      UPDATE payment_attempts SET status = 'submitted' WHERE id = ${attempt.attemptId}
    `;
    await testSql`
      INSERT INTO blockchain_transactions
        (payment_attempt_id, network, signature, transaction_type, status, submitted_at)
      VALUES
        (${attempt.attemptId}, 'mainnet-beta', ${signature}, 'payment', 'submitted', NOW())
    `;

    const customerAta = await deriveAta({ mint: USDC_MINT, owner: attempt.customerKp.pubkey });
    const [setup] = await testSql<[{ merchant_wallet: string }]>`
      SELECT merchant_settlement_wallet AS merchant_wallet
      FROM invoices WHERE id = ${attempt.invoiceId}
    `;
    const merchantAta = await deriveAta({ mint: USDC_MINT, owner: setup!.merchant_wallet });
    fixtureRpc.setParsedTransaction(
      signature,
      makeParsedUsdcTx({
        signature,
        customerWallet: attempt.customerKp.pubkey,
        customerAta,
        merchantWallet: setup!.merchant_wallet,
        merchantAta,
        amountRaw: 100_000_000n,
        reference: refRow!.reference_address,
      }),
    );

    const result = await reconcileAttempt({ attemptId: attempt.attemptId, rpc: fixtureRpc });
    expect(result.status).toBe('succeeded');
    expect(result.settlement).toBeDefined();
  });
});
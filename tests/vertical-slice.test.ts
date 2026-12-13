import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import {
  getTransactionDecoder,
  getTransactionEncoder,
  type Transaction,
} from '@solana/kit';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import { deriveAta } from '../src/solana/usdc-account.js';
import { SPL_TOKEN_PROGRAM } from '../src/solana/transfers.js';
import type { ParsedTransaction } from '../src/solana/types.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TEST_BASE_URL = 'http://test.local';

const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;
let fixtureRpc: FixtureSolanaRpc;

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function makeKeypair(seed: number): {
  priv: Uint8Array;
  pubkey: string;
  sign: (msg: string) => string;
} {
  const priv = new Uint8Array(32).fill(seed);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  const sign = (msg: string) =>
    bs58.encode(ed25519.sign(new TextEncoder().encode(msg), priv));
  return { priv, pubkey, sign };
}

async function walletAuth(
  kp: { pubkey: string; sign: (m: string) => string },
): Promise<{ sessionToken: string; userId: string }> {
  const challenge = await app.inject({
    method: 'POST',
    url: '/auth/challenge',
    payload: { address: kp.pubkey, network: 'mainnet-beta' },
  });
  expect(challenge.statusCode).toBe(200);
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
  expect(verify.statusCode).toBe(200);
  const body = verify.json();
  return { sessionToken: body.sessionToken, userId: body.userId };
}

async function getUsdcTokenId(): Promise<string> {
  const [row] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;
  return row!.id;
}

function makeFinalizedParsedTx(args: {
  signature: string;
  customerWallet: string;
  customerAta: string;
  merchantWallet: string;
  merchantAta: string;
  amountRaw: bigint;
  reference?: string;
}): ParsedTransaction {
  return {
    signature: args.signature,
    slot: 250_000_000,
    blockTime: Math.floor(Date.now() / 1000),
    err: null,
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
            tokenAmount: {
              amount: args.amountRaw.toString(),
              decimals: 6,
            },
          },
        },
      },
    ],
    innerInstructions: [],
    accountKeys: args.reference
      ? [args.customerWallet, args.customerAta, args.merchantAta, args.reference]
      : [args.customerWallet, args.customerAta, args.merchantAta],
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

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots, idempotency_keys CASCADE`;
}

// -----------------------------------------------------------------------------
// Lifecycle
// -----------------------------------------------------------------------------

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
    checkoutBaseUrl: TEST_BASE_URL,
    enableLiveSubmission: true,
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

// -----------------------------------------------------------------------------
// Test 1 — Full happy path (the "vertical slice")
// -----------------------------------------------------------------------------

describe('vertical slice - full happy path', () => {
  it('walks merchant onboarding -> invoice -> payment -> settlement -> paid', async () => {
    // ===== Step 1: Merchant wallet authentication =====
    const merchantKp = makeKeypair(1);
    const merchantAuth = await walletAuth(merchantKp);
    expect(merchantAuth.sessionToken).toBeTruthy();
    expect(merchantAuth.userId).toBeTruthy();

    // ===== Step 2: Create merchant (status: pending) =====
    const createMerchant = await app.inject({
      method: 'POST',
      url: '/merchants',
      headers: { authorization: `Bearer ${merchantAuth.sessionToken}` },
      payload: { name: 'Vertical Slice Shop', defaultCurrency: 'USD' },
    });
    expect(createMerchant.statusCode).toBe(201);
    const merchant = createMerchant.json();
    expect(merchant.status).toBe('pending');
    expect(merchant.slug).toBe('vertical-slice-shop');

    // ===== Step 3: Attach the verified settlement wallet =====
    const attachWallet = await app.inject({
      method: 'POST',
      url: `/merchants/${merchant.id}/settlement-wallets`,
      headers: { authorization: `Bearer ${merchantAuth.sessionToken}` },
      payload: {
        address: merchantKp.pubkey,
        network: 'mainnet-beta',
        setAsPrimary: true,
      },
    });
    expect(attachWallet.statusCode).toBe(201);
    const attachBody = attachWallet.json();
    expect(attachBody.wallet.isPrimary).toBe(true);
    expect(attachBody.usdcAta).toBeTruthy();
    expect(attachBody.usdcAtaStatus).toBe('unknown'); // NoopSolanaRpc returns null

    // ===== Step 4: Activate merchant =====
    const activate = await app.inject({
      method: 'PATCH',
      url: `/merchants/${merchant.id}`,
      headers: { authorization: `Bearer ${merchantAuth.sessionToken}` },
      payload: { status: 'active' },
    });
    expect(activate.statusCode).toBe(200);
    expect(activate.json().status).toBe('active');

    // ===== Step 5: Create $100 USD invoice (idempotent) =====
    const idempotencyKey = 'vertical-slice-e2e-1';
    const createInvoice = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: {
        authorization: `Bearer ${merchantAuth.sessionToken}`,
        'idempotency-key': idempotencyKey,
      },
      payload: { merchantId: merchant.id, amountMinor: '10000' },
    });
    expect(createInvoice.statusCode).toBe(201);
    expect(createInvoice.headers['idempotency-status']).toBe('fresh');
    const invoice = createInvoice.json();
    expect(invoice.status).toBe('open');
    expect(invoice.amountMinor).toBe('10000');
    expect(invoice.currencyCode).toBe('USD');
    expect(invoice.settlementAsset).toBe('USDC');
    expect(invoice.settlementTargetRaw).toBe('100000000'); // 100 USDC
    expect(invoice.paymentLinkToken).toBeTruthy();
    expect(invoice.checkoutUrl).toBe(`${TEST_BASE_URL}/pay/${invoice.paymentLinkToken}`);

    // ===== Step 6: Public checkout (no auth) =====
    const checkout = await app.inject({
      method: 'GET',
      url: `/pay/${invoice.paymentLinkToken}`,
    });
    expect(checkout.statusCode).toBe(200);
    const checkoutBody = checkout.json();
    expect(checkoutBody.status).toBe('open');
    expect(checkoutBody.isExpired).toBe(false);
    expect(checkoutBody.outstandingTargetRaw).toBe('100000000');
    expect(checkoutBody.activeAttempt).toBeNull();
    expect(checkoutBody.amountDisplay).toBe('100.00');
    expect(checkoutBody.currencySymbol).toBe('$');
    expect(checkoutBody.merchantName).toBe('Vertical Slice Shop');
    // No internal IDs leaked
    expect(checkoutBody.invoiceId).toBeUndefined();
    expect(checkoutBody.merchantId).toBeUndefined();

    // ===== Step 7: Customer creates a USDC quote =====
    const usdcTokenId = await getUsdcTokenId();
    const createQuote = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcTokenId },
    });
    expect(createQuote.statusCode).toBe(201);
    const quote = createQuote.json();
    expect(quote.status).toBe('active');
    expect(quote.inputAmountRaw).toBe('100000000');
    expect(quote.expectedOutputRaw).toBe('100000000');
    expect(quote.minimumOutputRaw).toBe('100000000');

    // ===== Step 8: Customer creates a payment attempt =====
    const customerKp = makeKeypair(2);
    const createAttempt = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: customerKp.pubkey },
    });
    expect(createAttempt.statusCode).toBe(201);
    const attemptBody = createAttempt.json();
    const attempt = attemptBody.attempt;
    const accessToken = attemptBody.accessToken;
    expect(attempt.status).toBe('preparing');
    expect(attempt.quoteId).toBe(quote.id);
    expect(attempt.minimumOutputRaw).toBe('100000000');
    expect(accessToken).toBeTruthy();

    // ===== Step 9: Prepare the unsigned transaction =====
    const prepare = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/attempt/${attempt.id}/prepare`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(prepare.statusCode).toBe(200);
    const prepareBody = prepare.json();
    expect(prepareBody.messageBase64).toBeTruthy();
    expect(prepareBody.summary.from).toBe(customerKp.pubkey);
    expect(prepareBody.summary.merchantWallet).toBe(merchantKp.pubkey);
    expect(prepareBody.summary.mint).toBe(USDC_MINT);
    expect(prepareBody.summary.amountRaw).toBe('100000000');
    expect(prepareBody.summary.network).toBe('mainnet-beta');

    // ===== Step 10: Customer signs the prepared message =====
    const wireBytes = Buffer.from(prepareBody.messageBase64, 'base64');
    const tx = getTransactionDecoder().decode(new Uint8Array(wireBytes));
    const msgBytes = new Uint8Array(tx.messageBytes);
    const sig = ed25519.sign(msgBytes, customerKp.priv);
    const signature = bs58.encode(sig);
    const signedTx = {
      ...tx,
      signatures: { [customerKp.pubkey]: sig },
    } as unknown as Transaction;
    const signedWire = getTransactionEncoder().encode(signedTx);
    const signedBase64 = Buffer.from(signedWire).toString('base64');

    // ===== Step 11: Submit the signed transaction =====
    const submit = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/attempt/${attempt.id}/submit`,
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { signedTransactionBase64: signedBase64 },
    });
    expect(submit.statusCode).toBe(202);
    const submitBody = submit.json();
    expect(submitBody.signature).toBe(signature);
    expect(submitBody.broadcast).toBe(true);
    expect(submitBody.replayed).toBe(false);
    expect(fixtureRpc.sentTransactions).toHaveLength(1);
    expect(fixtureRpc.sentTransactions[0]).toBe(signedBase64);

    // ===== Step 12: Simulate on-chain finalization =====
    const customerAta = await deriveAta({
      mint: USDC_MINT,
      owner: customerKp.pubkey,
    });
    const merchantAta = await deriveAta({
      mint: USDC_MINT,
      owner: merchantKp.pubkey,
    });
    // AUD-011: fetch the attempt's payment reference so the fixture can
    // include it in accountKeys. Post-AUD-011 the verifier rejects
    // transactions that don't carry the reference.
    const [refRow] = await testSql<[{ reference_address: string }]>`
      SELECT reference_address FROM payment_references
      WHERE payment_attempt_id = ${attempt.id}
      LIMIT 1
    `;
    if (!refRow) throw new Error('missing reference for attempt');
    fixtureRpc.setParsedTransaction(
      signature,
      makeFinalizedParsedTx({
        signature,
        customerWallet: customerKp.pubkey,
        customerAta,
        merchantWallet: merchantKp.pubkey,
        merchantAta,
        amountRaw: 100_000_000n,
        reference: refRow.reference_address,
      }),
    );

    // ===== Step 13: Poll status — auto-reconciles =====
    const status = await app.inject({
      method: 'GET',
      url: `/pay/${invoice.paymentLinkToken}/attempt/${attempt.id}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(status.statusCode).toBe(200);
    const statusBody = status.json();

    // ===== Step 14: Assertions on final state =====
    expect(statusBody.attempt.status).toBe('succeeded');
    expect(statusBody.settlement).not.toBeNull();
    expect(statusBody.settlement.amountRaw).toBe('100000000');
    expect(statusBody.settlement.outstandingBeforeRaw).toBe('100000000');
    expect(statusBody.settlement.surplusRaw).toBe('0');
    expect(statusBody.settlement.invoiceStatusAfter).toBe('paid');
    expect(statusBody.invoice.status).toBe('paid');

    // ===== Step 15: Checkout reflects paid state =====
    const checkoutAfter = await app.inject({
      method: 'GET',
      url: `/pay/${invoice.paymentLinkToken}`,
    });
    expect(checkoutAfter.statusCode).toBe(200); // paid is 200, not 410
    const checkoutAfterBody = checkoutAfter.json();
    expect(checkoutAfterBody.status).toBe('paid');
    expect(checkoutAfterBody.outstandingTargetRaw).toBe('0');

    // ===== Step 16: DB invariants =====
    const [counts] = await testSql<[{
      invoices: string;
      attempts: string;
      txs: string;
      settlements: string;
    }]>`
      SELECT
        (SELECT COUNT(*)::text FROM invoices) AS invoices,
        (SELECT COUNT(*)::text FROM payment_attempts) AS attempts,
        (SELECT COUNT(*)::text FROM blockchain_transactions) AS txs,
        (SELECT COUNT(*)::text FROM settlements) AS settlements
    `;
    expect(counts!.invoices).toBe('1');
    expect(counts!.attempts).toBe('1');
    expect(counts!.txs).toBe('1');
    expect(counts!.settlements).toBe('1');
  });
});

// -----------------------------------------------------------------------------
// Test 2 — Idempotency replay of invoice creation
// -----------------------------------------------------------------------------

describe('vertical slice - idempotency replay', () => {
  it('returns the same invoice when the same key and body are used again', async () => {
    const merchantKp = makeKeypair(10);
    const { sessionToken } = await walletAuth(merchantKp);

    const createMerchant = await app.inject({
      method: 'POST',
      url: '/merchants',
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { name: 'Idem Shop', defaultCurrency: 'USD' },
    });
    const merchant = createMerchant.json();
    await app.inject({
      method: 'POST',
      url: `/merchants/${merchant.id}/settlement-wallets`,
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { address: merchantKp.pubkey, network: 'mainnet-beta' },
    });
    await app.inject({
      method: 'PATCH',
      url: `/merchants/${merchant.id}`,
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { status: 'active' },
    });

    const idempotencyKey = 'idem-replay-1';
    const body = { merchantId: merchant.id, amountMinor: '5000' };

    const first = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: {
        authorization: `Bearer ${sessionToken}`,
        'idempotency-key': idempotencyKey,
      },
      payload: body,
    });
    expect(first.statusCode).toBe(201);
    expect(first.headers['idempotency-status']).toBe('fresh');
    const firstBody = first.json();

    const second = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: {
        authorization: `Bearer ${sessionToken}`,
        'idempotency-key': idempotencyKey,
      },
      payload: body,
    });
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotency-status']).toBe('replayed');
    const secondBody = second.json();

    // Same invoice — no new row
    expect(secondBody.id).toBe(firstBody.id);
    expect(secondBody.paymentLinkToken).toBe(firstBody.paymentLinkToken);
    expect(secondBody.checkoutUrl).toBe(firstBody.checkoutUrl);

    // Only 1 invoice in DB
    const [row] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM invoices`;
    expect(row!.count).toBe('1');
  });
});

// -----------------------------------------------------------------------------
// Test 3 — Concurrent attempt guard (ADR-018)
// -----------------------------------------------------------------------------

describe('vertical slice - one active attempt per invoice', () => {
  it('rejects a second active attempt on the same invoice', async () => {
    const merchantKp = makeKeypair(20);
    const { sessionToken } = await walletAuth(merchantKp);

    const createMerchant = await app.inject({
      method: 'POST',
      url: '/merchants',
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { name: 'Guard Shop', defaultCurrency: 'USD' },
    });
    const merchant = createMerchant.json();
    await app.inject({
      method: 'POST',
      url: `/merchants/${merchant.id}/settlement-wallets`,
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { address: merchantKp.pubkey, network: 'mainnet-beta' },
    });
    await app.inject({
      method: 'PATCH',
      url: `/merchants/${merchant.id}`,
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { status: 'active' },
    });

    const createInvoice = await app.inject({
      method: 'POST',
      url: '/invoices',
      headers: { authorization: `Bearer ${sessionToken}` },
      payload: { merchantId: merchant.id, amountMinor: '1000' },
    });
    const invoice = createInvoice.json();
    const usdcTokenId = await getUsdcTokenId();

    // Create two quotes before any attempt exists
    const quoteA = (
      await app.inject({
        method: 'POST',
        url: `/pay/${invoice.paymentLinkToken}/quote`,
        payload: { paymentTokenId: usdcTokenId },
      })
    ).json();
    const quoteB = (
      await app.inject({
        method: 'POST',
        url: `/pay/${invoice.paymentLinkToken}/quote`,
        payload: { paymentTokenId: usdcTokenId },
      })
    ).json();
    expect(quoteA.id).not.toBe(quoteB.id);

    // Attempt from quote A succeeds
    const customerA = makeKeypair(21);
    const attemptA = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/quote/${quoteA.id}/attempt`,
      payload: { customerWallet: customerA.pubkey },
    });
    expect(attemptA.statusCode).toBe(201);

    // Attempt from quote B is rejected — invoice already has an active attempt
    const customerB = makeKeypair(22);
    const attemptB = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/quote/${quoteB.id}/attempt`,
      payload: { customerWallet: customerB.pubkey },
    });
    expect(attemptB.statusCode).toBe(409);
    expect(attemptB.json().error.code).toBe('ACTIVE_ATTEMPT_EXISTS');

    // A new quote is also rejected while an active attempt exists
    const quoteC = await app.inject({
      method: 'POST',
      url: `/pay/${invoice.paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcTokenId },
    });
    expect(quoteC.statusCode).toBe(409);
    expect(quoteC.json().error.code).toBe('ACTIVE_ATTEMPT_EXISTS');

    // Still exactly one attempt in the DB
    const [row] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM payment_attempts`;
    expect(row!.count).toBe('1');
  });
});
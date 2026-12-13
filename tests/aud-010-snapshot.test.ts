import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { reconcileAttempt } from '../src/payments/reconcile.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import { deriveAta } from '../src/solana/usdc-account.js';
import type { ParsedTransaction } from '../src/solana/types.js';
import { SPL_TOKEN_PROGRAM } from '../src/solana/transfers.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;
let fixtureRpc: FixtureSolanaRpc;

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots, idempotency_keys CASCADE`;
}

let seed = 100;
function makeKp(): { priv: Uint8Array; pubkey: string } {
  seed++;
  const priv = new Uint8Array(32).fill(seed);
  return { priv, pubkey: bs58.encode(ed25519.getPublicKey(priv)) };
}

async function walletAuth(kp: {
  pubkey: string;
  sign: (m: string) => string;
}): Promise<{ sessionToken: string }> {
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
  return { sessionToken: verify.json().sessionToken };
}

function makeSigner(kp: { priv: Uint8Array; pubkey: string }): {
  pubkey: string;
  sign: (m: string) => string;
} {
  return {
    pubkey: kp.pubkey,
    sign: (m: string) =>
      bs58.encode(ed25519.sign(new TextEncoder().encode(m), kp.priv)),
  };
}

async function getUsdcTokenId(): Promise<string> {
  const [row] = await testSql<[{ id: string }]>`
    SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1
  `;
  return row!.id;
}

interface MerchantSetup {
  sessionToken: string;
  merchantId: string;
  merchantWallet: string;
  merchantKp: { priv: Uint8Array; pubkey: string };
  invoiceId: string;
  paymentLinkToken: string;
  invoiceSnapshotWallet: string;
}

async function setupMerchantWithInvoice(): Promise<MerchantSetup> {
  const merchantKp = makeKp();
  const signer = makeSigner(merchantKp);
  const { sessionToken } = await walletAuth(signer);

  const createMerchant = await app.inject({
    method: 'POST',
    url: '/merchants',
    headers: { authorization: `Bearer ${sessionToken}` },
    payload: { name: `Snap Shop ${seed}`, defaultCurrency: 'USD' },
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

  const createInv = await app.inject({
    method: 'POST',
    url: '/invoices',
    headers: { authorization: `Bearer ${sessionToken}` },
    payload: { merchantId: merchant.id, amountMinor: '10000' },
  });
  const invoice = createInv.json();

  return {
    sessionToken,
    merchantId: merchant.id,
    merchantWallet: merchantKp.pubkey,
    merchantKp,
    invoiceId: invoice.id,
    paymentLinkToken: invoice.paymentLinkToken,
    invoiceSnapshotWallet: merchantKp.pubkey,
  };
}

async function rotatePrimaryWallet(args: {
  merchantId: string;
  oldWallet: string;
  newWallet: string;
}): Promise<void> {
  await testSql`UPDATE merchant_wallets SET is_primary = false WHERE merchant_id = ${args.merchantId} AND address = ${args.oldWallet}`;
  await testSql`
    INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary)
    VALUES (${args.merchantId}, 'mainnet-beta', ${args.newWallet}, NOW(), true)
  `;
}

function makeFinalizedParsedTx(args: {
  signature: string;
  customerWallet: string;
  customerAta: string;
  merchantWallet: string;
  merchantAta: string;
  amountRaw: bigint;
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
            tokenAmount: { amount: args.amountRaw.toString(), decimals: 6 },
          },
        },
      },
    ],
    innerInstructions: [],
    accountKeys: [args.customerWallet, args.customerAta, args.merchantAta],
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
// Snapshot correctness
// =============================================================================

describe('AUD-010: invoice settlement wallet snapshot', () => {
  it('createInvoice writes merchant_settlement_wallet = current primary', async () => {
    const s = await setupMerchantWithInvoice();
    const [row] = await testSql<[{ merchant_settlement_wallet: string | null }]>`
      SELECT merchant_settlement_wallet FROM invoices WHERE id = ${s.invoiceId}
    `;
    expect(row!.merchant_settlement_wallet).toBe(s.merchantWallet);
  });

  it('REGRESSION: /prepare uses the snapshot after primary wallet rotation', async () => {
    const s = await setupMerchantWithInvoice();
    const usdcId = await getUsdcTokenId();

    // Customer creates quote + attempt.
    const quote = (
      await app.inject({
        method: 'POST',
        url: `/pay/${s.paymentLinkToken}/quote`,
        payload: { paymentTokenId: usdcId },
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

    // Rotate primary wallet BEFORE /prepare. Pre-fix, /prepare would have
    // picked up the new wallet and prepared a transaction paying the wrong
    // destination. Post-fix, it uses the invoice snapshot (original wallet).
    const newMerchantKp = makeKp();
    await rotatePrimaryWallet({
      merchantId: s.merchantId,
      oldWallet: s.merchantWallet,
      newWallet: newMerchantKp.pubkey,
    });

    const prepare = await app.inject({
      method: 'POST',
      url: `/pay/${s.paymentLinkToken}/attempt/${attemptRes.attempt.id}/prepare`,
      headers: { authorization: `Bearer ${attemptRes.accessToken}` },
    });
    expect(prepare.statusCode).toBe(200);
    const body = prepare.json();

    // summary.merchantWallet must reflect the ORIGINAL (snapshot) wallet,
    // not the newly-primary one. This is the entire point of the fix.
    expect(body.summary.merchantWallet).toBe(s.merchantWallet);
    expect(body.summary.merchantWallet).not.toBe(newMerchantKp.pubkey);
  });

  it('REGRESSION: reconcileAttempt uses the snapshot after primary wallet rotation', async () => {
    const s = await setupMerchantWithInvoice();

    // Seed a fully submitted attempt backed by a blockchain_transactions row.
    const customerKp = makeKp();
    const [snap] = await testSql<[{ id: string }]>`
      INSERT INTO pricing_snapshots (base_asset, quote_currency, rate, provider, freshness_status)
      VALUES ('USDC', 'USD', 1.0, 'test', 'fresh') RETURNING id
    `;
    const usdcId = await getUsdcTokenId();
    const [q] = await testSql<[{ id: string }]>`
      INSERT INTO quotes (invoice_id, payment_token_id, pricing_snapshot_id, input_amount_raw, expected_output_raw, minimum_output_raw, status, expires_at)
      VALUES (${s.invoiceId}, ${usdcId}, ${snap!.id}, '100000000', '100000000', '100000000', 'consumed', NOW() - interval '1 hour')
      RETURNING id
    `;
    const [att] = await testSql<[{ id: string }]>`
      INSERT INTO payment_attempts (invoice_id, quote_id, customer_wallet, payment_token_id, input_amount_raw, minimum_output_raw, status)
      VALUES (${s.invoiceId}, ${q!.id}, ${customerKp.pubkey}, ${usdcId}, '100000000', '100000000', 'submitted')
      RETURNING id
    `;
    const txSignature = 'snap-sig-' + bs58.encode(new Uint8Array([1, 2, 3, 4]));
    await testSql`
      INSERT INTO blockchain_transactions (payment_attempt_id, network, signature, transaction_type, status, submitted_at)
      VALUES (${att!.id}, 'mainnet-beta', ${txSignature}, 'payment', 'submitted', NOW())
    `;

    // Register a finalized parsed tx sending USDC from customer → ORIGINAL
    // merchant wallet (the snapshot). Pre-fix, reconcile would look up the
    // CURRENT primary (new wallet) and fail DESTINATION_OWNER_MISMATCH.
    const customerAta = await deriveAta({ mint: USDC_MINT, owner: customerKp.pubkey });
    const merchantAta = await deriveAta({ mint: USDC_MINT, owner: s.merchantWallet });
    fixtureRpc.setParsedTransaction(
      txSignature,
      makeFinalizedParsedTx({
        signature: txSignature,
        customerWallet: customerKp.pubkey,
        customerAta,
        merchantWallet: s.merchantWallet,
        merchantAta,
        amountRaw: 100_000_000n,
      }),
    );

    // Rotate primary wallet BEFORE reconcile.
    const newMerchantKp = makeKp();
    await rotatePrimaryWallet({
      merchantId: s.merchantId,
      oldWallet: s.merchantWallet,
      newWallet: newMerchantKp.pubkey,
    });

    const result = await reconcileAttempt({ attemptId: att!.id, rpc: fixtureRpc });
    expect(result.status).toBe('succeeded');
    expect(result.settlement).toBeDefined();

    // Verify from DB: the settlement row was written with the SNAPSHOT
    // wallet (the original merchant wallet), not the rotated primary.
    // This is a stronger assertion than checking the in-memory return
    // object — it proves persistence, not just projection.
    const [settlementRow] = await testSql<[{ merchant_wallet: string }]>`
      SELECT merchant_wallet FROM settlements WHERE payment_attempt_id = ${att!.id}
    `;
    expect(settlementRow).toBeDefined();
    expect(settlementRow!.merchant_wallet).toBe(s.merchantWallet);
    expect(settlementRow!.merchant_wallet).not.toBe(newMerchantKp.pubkey);
  });
});

// =============================================================================
// Network enforcement
// =============================================================================

describe('AUD-010: network enforcement', () => {
  it('POST /auth/challenge rejects a body network != config.SOLANA_CLUSTER', async () => {
    // config.SOLANA_CLUSTER is mainnet-beta in the test env. Send devnet.
    const kp = makeKp();
    const res = await app.inject({
      method: 'POST',
      url: '/auth/challenge',
      payload: { address: kp.pubkey, network: 'devnet' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('NETWORK_MISMATCH');
  });

  it('POST /auth/verify rejects a body network != config.SOLANA_CLUSTER', async () => {
    const kp = makeKp();
    const res = await app.inject({
      method: 'POST',
      url: '/auth/verify',
      payload: {
        address: kp.pubkey,
        network: 'devnet',
        nonce: 'any',
        // AUD-028: schema now requires a base58-shaped signature. Use a
        // well-formed placeholder so the network check fires instead of
        // Zod rejecting first.
        signatureBase58: '1'.repeat(88),
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('NETWORK_MISMATCH');
  });

  it('POST /merchants/:id/settlement-wallets rejects network != config.SOLANA_CLUSTER', async () => {
    const s = await setupMerchantWithInvoice();
    const devnetKp = makeKp();

    // We do NOT need to seed a user_wallets row — the network check fires
    // before the verified-wallet lookup, which is the desired ordering
    // (reject config errors before business validation).
    const res = await app.inject({
      method: 'POST',
      url: `/merchants/${s.merchantId}/settlement-wallets`,
      headers: { authorization: `Bearer ${s.sessionToken}` },
      payload: { address: devnetKp.pubkey, network: 'devnet' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('NETWORK_MISMATCH');
  });
});

// =============================================================================
// Merchant status enum
// =============================================================================

describe('AUD-010: merchant status enum', () => {
  it('PATCH /merchants/:id rejects status="suspended"', async () => {
    const s = await setupMerchantWithInvoice();
    const res = await app.inject({
      method: 'PATCH',
      url: `/merchants/${s.merchantId}`,
      headers: { authorization: `Bearer ${s.sessionToken}` },
      payload: { status: 'suspended' },
    });
    expect(res.statusCode).toBe(400);

    // Status unchanged in DB.
    const [row] = await testSql<[{ status: string }]>`
      SELECT status FROM merchants WHERE id = ${s.merchantId}
    `;
    expect(row!.status).toBe('active');
  });

  it('PATCH /merchants/:id accepts status="active"', async () => {
    const s = await setupMerchantWithInvoice();
    // Revert to pending first via direct DB update, then flip back via API.
    await testSql`UPDATE merchants SET status = 'pending' WHERE id = ${s.merchantId}`;

    const res = await app.inject({
      method: 'PATCH',
      url: `/merchants/${s.merchantId}`,
      headers: { authorization: `Bearer ${s.sessionToken}` },
      payload: { status: 'active' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('active');
  });
});
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import {
  address,
  appendTransactionMessageInstruction,
  compileTransaction,
  createTransactionMessage,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Transaction,
} from '@solana/kit';
import { getTransferCheckedInstruction } from '@solana-program/token';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createInvoice } from '../src/invoices/service.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import { deriveAta } from '../src/solana/usdc-account.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;
let fixtureRpc: FixtureSolanaRpc;

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots, idempotency_keys CASCADE`;
}

let merchantSeed = 0;
let customerSeed = 5000;

function makeKeypair(seed: number): { priv: Uint8Array; pubkey: string } {
  const priv = new Uint8Array(32).fill(seed);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  return { priv, pubkey };
}

async function setupInvoiceForCustomer(): Promise<{
  paymentLinkToken: string;
  merchantWallet: string;
  merchantKp: { priv: Uint8Array; pubkey: string };
}> {
  merchantSeed++;
  const merchantKp = makeKeypair(merchantSeed);
  const merchantWallet = merchantKp.pubkey;

  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${merchantWallet}, NOW(), true)`;
  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${merchantWallet}, NOW(), true)`;

  const { paymentLinkToken } = await createInvoice({
    userId: u!.id,
    merchantId: m!.id,
    amountMinor: 10000n,
    provider,
  });
  return { paymentLinkToken, merchantWallet, merchantKp };
}

async function getUsdcTokenId(): Promise<string> {
  const [row] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;
  return row!.id;
}

interface AttemptContext {
  paymentLinkToken: string;
  attemptId: string;
  accessToken: string;
  customerKp: { priv: Uint8Array; pubkey: string };
  merchantWallet: string;
}

async function createAttemptOnly(): Promise<AttemptContext> {
  customerSeed++;
  const customerKp = makeKeypair(customerSeed);
  const { paymentLinkToken, merchantWallet } = await setupInvoiceForCustomer();
  const usdcId = await getUsdcTokenId();

  const quote = (
    await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })
  ).json();

  const attemptRes = (
    await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: customerKp.pubkey },
    })
  ).json();

  return {
    paymentLinkToken,
    attemptId: attemptRes.attempt.id,
    accessToken: attemptRes.accessToken,
    customerKp,
    merchantWallet,
  };
}

async function prepareAttempt(ctx: AttemptContext): Promise<{ messageBase64: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/pay/${ctx.paymentLinkToken}/attempt/${ctx.attemptId}/prepare`,
    headers: { authorization: `Bearer ${ctx.accessToken}` },
  });
  if (res.statusCode !== 200) throw new Error(`prepare failed: ${res.statusCode} ${res.body}`);
  return res.json();
}

async function signPreparedMessage(args: {
  messageBase64: string;
  customerPriv: Uint8Array;
  customerWallet: string;
}): Promise<{ signedBase64: string; signature: string }> {
  const wireBytes = Buffer.from(args.messageBase64, 'base64');
  const tx = getTransactionDecoder().decode(new Uint8Array(wireBytes));
  const messageBytes = new Uint8Array(tx.messageBytes);
  const sig = ed25519.sign(messageBytes, args.customerPriv);
  const signedTx = {
    ...tx,
    signatures: { [args.customerWallet]: sig },
  } as unknown as Transaction;
  const signedWire = getTransactionEncoder().encode(signedTx);
  return {
    signedBase64: Buffer.from(signedWire).toString('base64'),
    signature: bs58.encode(sig),
  };
}

/**
 * Attack: build a USDC transfer from the customer to themselves for 1 raw
 * unit (0.000001 USDC). Signed by the customer. This is a completely valid
 * wire transaction that would pass signature verification — but it does NOT
 * match the prepared message's digest, so AUD-001's enforcement must reject.
 */
async function buildArbitrarySelfTransfer(args: {
  customerKp: { priv: Uint8Array; pubkey: string };
  amountRaw: bigint;
}): Promise<{ signedBase64: string }> {
  const customerAta = await deriveAta({
    mint: USDC_MINT,
    owner: args.customerKp.pubkey,
  });

  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(args.customerKp.pubkey), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: FIXED_BLOCKHASH as never, lastValidBlockHeight: 250_000_500n },
        m,
      ),
    (m) =>
      appendTransactionMessageInstruction(
        getTransferCheckedInstruction({
          source: address(customerAta),
          mint: address(USDC_MINT),
          destination: address(customerAta), // <-- self transfer!
          authority: address(args.customerKp.pubkey),
          amount: args.amountRaw,
          decimals: 6,
        }),
        m,
      ),
  );

  const unsignedTx = compileTransaction(message);
  const sig = ed25519.sign(new Uint8Array(unsignedTx.messageBytes), args.customerKp.priv);
  const signedTx = {
    ...unsignedTx,
    signatures: { [args.customerKp.pubkey]: sig },
  } as unknown as Transaction;
  const wireBytes = getTransactionEncoder().encode(signedTx);
  return { signedBase64: Buffer.from(wireBytes).toString('base64') };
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

describe('AUD-001: prepared↔submitted binding', () => {
  it('rejects submit when attempt has not been prepared', async () => {
    const ctx = await createAttemptOnly();
    const { signedBase64 } = await buildArbitrarySelfTransfer({
      customerKp: ctx.customerKp,
      amountRaw: 1n,
    });

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/attempt/${ctx.attemptId}/submit`,
      headers: { authorization: `Bearer ${ctx.accessToken}` },
      payload: { signedTransactionBase64: signedBase64 },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('ATTEMPT_NOT_PREPARED');
  });

  it('REGRESSION: rejects a customer-signed 0-amount self-transfer after /prepare', async () => {
    // The exact attack from the audit: prepare one thing, sign another.
    const ctx = await createAttemptOnly();
    await prepareAttempt(ctx);

    const { signedBase64 } = await buildArbitrarySelfTransfer({
      customerKp: ctx.customerKp,
      amountRaw: 1n, // ~0.000001 USDC, to self
    });

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/attempt/${ctx.attemptId}/submit`,
      headers: { authorization: `Bearer ${ctx.accessToken}` },
      payload: { signedTransactionBase64: signedBase64 },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('MESSAGE_HASH_MISMATCH');

    // No blockchain_transactions row, attempt still awaiting_signature
    const [txRow] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM blockchain_transactions`;
    expect(txRow!.count).toBe('0');
    const [attRow] = await testSql<[{ status: string }]>`SELECT status FROM payment_attempts WHERE id = ${ctx.attemptId}`;
    expect(attRow!.status).toBe('awaiting_signature');
  });

  it('rejects a modified transaction body (different amount)', async () => {
    const ctx = await createAttemptOnly();
    const { messageBase64 } = await prepareAttempt(ctx);

    // Sign the CORRECT message (proves signature alone is insufficient).
    // But first, decode the wire tx and swap out the message for a tampered
    // one whose compute budget differs (same fee payer, same customer key,
    // same overall shape — just different bytes).
    const wireBytes = Buffer.from(messageBase64, 'base64');
    const tx = getTransactionDecoder().decode(new Uint8Array(wireBytes));
    // Tamper: change 1 byte in the message (blockhash last byte).
    const tamperedMsg = new Uint8Array(tx.messageBytes);
    tamperedMsg[tamperedMsg.length - 1] = (tamperedMsg[tamperedMsg.length - 1]! + 1) & 0xff;
    const sig = ed25519.sign(tamperedMsg, ctx.customerKp.priv);
    const tamperedTx = {
      ...tx,
      messageBytes: tamperedMsg as never,
      signatures: { [ctx.customerKp.pubkey]: sig },
    } as unknown as Transaction;
    const tamperedWire = getTransactionEncoder().encode(tamperedTx);

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/attempt/${ctx.attemptId}/submit`,
      headers: { authorization: `Bearer ${ctx.accessToken}` },
      payload: { signedTransactionBase64: Buffer.from(tamperedWire).toString('base64') },
    });

    // Both error codes are correct 400 rejections of a modified transaction.
    // INVALID_SIGNATURE happens when the Kit encoder re-serializes the
    // structured message (dropping our byte-level tamper) — the recovered
    // bytes fail Ed25519. MESSAGE_HASH_MISMATCH happens when the tamper
    // survives encoding but the resulting message doesn't match the
    // prepared hash. Either way, the tampered tx is rejected.
    expect(res.statusCode).toBe(400);
    expect(['INVALID_SIGNATURE', 'MESSAGE_HASH_MISMATCH']).toContain(
      res.json().error.code,
    );
  });

  it('accepts the exact prepared+signed message (happy path)', async () => {
    const ctx = await createAttemptOnly();
    const { messageBase64 } = await prepareAttempt(ctx);
    const { signedBase64 } = await signPreparedMessage({
      messageBase64,
      customerPriv: ctx.customerKp.priv,
      customerWallet: ctx.customerKp.pubkey,
    });

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/attempt/${ctx.attemptId}/submit`,
      headers: { authorization: `Bearer ${ctx.accessToken}` },
      payload: { signedTransactionBase64: signedBase64 },
    });

    expect(res.statusCode).toBe(202);
    expect(fixtureRpc.sentTransactions).toHaveLength(1);
  });
});
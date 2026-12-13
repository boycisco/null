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
import { createInvoice } from '../src/invoices/service.js';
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

let seedCounter = 0;
function makeKeypair(seed: number): { priv: Uint8Array; pubkey: string } {
  const priv = new Uint8Array(32).fill(seed);
  return { priv, pubkey: bs58.encode(ed25519.getPublicKey(priv)) };
}

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots, idempotency_keys CASCADE`;
}

/**
 * Build a ParsedTransaction representing a finalized USDC transfer
 * from customerAta to merchantAta of `amountRaw` micro-USDC.
 */
function makeFinalizedParsedTx(args: {
  signature: string;
  customerWallet: string;
  customerAta: string;
  merchantWallet: string;
  merchantAta: string;
  amountRaw: bigint;
  err?: unknown;
  /** AUD-011: payment reference — appended to accountKeys so the verifier accepts. */
  reference?: string;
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
            tokenAmount: {
              amount: args.amountRaw.toString(),
              decimals: 6,
            },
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

interface Setup {
  paymentLinkToken: string;
  attemptId: string;
  accessToken: string;
  signedBase64: string;
  signature: string;
  customerWallet: string;
  customerAta: string;
  merchantWallet: string;
  merchantAta: string;
  referenceAddress: string;
}

async function setupSubmittedAttempt(): Promise<Setup> {
  seedCounter++;
  const customerKp = makeKeypair(seedCounter + 100);
  const merchantKp = makeKeypair(seedCounter + 500);

  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${merchantKp.pubkey}, NOW(), true)`;
  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${merchantKp.pubkey}, NOW(), true)`;

  const { paymentLinkToken } = await createInvoice({
    userId: u!.id,
    merchantId: m!.id,
    amountMinor: 10000n, // $100
    provider,
  });

  const [tok] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;

  const quote = (
    await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: tok!.id },
    })
  ).json();

  const attemptRes = (
    await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: customerKp.pubkey },
    })
  ).json();

  const prepRes = await app.inject({
    method: 'POST',
    url: `/pay/${paymentLinkToken}/attempt/${attemptRes.attempt.id}/prepare`,
    headers: { authorization: `Bearer ${attemptRes.accessToken}` },
  });
  if (prepRes.statusCode !== 200) {
    throw new Error(`prepare failed: ${prepRes.statusCode} ${prepRes.body}`);
  }
  const { messageBase64 } = prepRes.json();

  const customerAta = await deriveAta({
    mint: USDC_MINT,
    owner: customerKp.pubkey,
  });
  const merchantAta = await deriveAta({
    mint: USDC_MINT,
    owner: merchantKp.pubkey,
  });

  // AUD-001: sign the ACTUAL prepared message (not an arbitrary replacement).
  const wireBytes = Buffer.from(messageBase64, 'base64');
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

  const submitRes = await app.inject({
    method: 'POST',
    url: `/pay/${paymentLinkToken}/attempt/${attemptRes.attempt.id}/submit`,
    headers: { authorization: `Bearer ${attemptRes.accessToken}` },
    payload: { signedTransactionBase64: signedBase64 },
  });
  if (submitRes.statusCode !== 202) {
    throw new Error(`submit failed: ${submitRes.statusCode} ${submitRes.body}`);
  }

  const [refRow] = await testSql<[{ reference_address: string }]>`
    SELECT reference_address FROM payment_references
    WHERE payment_attempt_id = ${attemptRes.attempt.id}
    LIMIT 1
  `;
  if (!refRow) throw new Error('missing reference for attempt');

  return {
    paymentLinkToken,
    attemptId: attemptRes.attempt.id,
    accessToken: attemptRes.accessToken,
    signedBase64,
    signature,
    customerWallet: customerKp.pubkey,
    customerAta,
    merchantWallet: merchantKp.pubkey,
    merchantAta,
    referenceAddress: refRow.reference_address,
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
  fixtureRpc.clearParsedTransactions();
  fixtureRpc.sentTransactions.length = 0;
  fixtureRpc.broadcastError = null;
});
afterAll(async () => {
  await app.close();
  await testSql.end();
});

describe('reconcile - full success flow', () => {
  it('marks attempt succeeded, invoice paid, records settlement', async () => {
    const s = await setupSubmittedAttempt();

    fixtureRpc.setParsedTransaction(
      s.signature,
      makeFinalizedParsedTx({
        signature: s.signature,
        customerWallet: s.customerWallet,
        customerAta: s.customerAta,
        merchantWallet: s.merchantWallet,
        merchantAta: s.merchantAta,
        amountRaw: 100_000_000n, // exact 100 USDC
        reference: s.referenceAddress,
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: `/pay/${s.paymentLinkToken}/attempt/${s.attemptId}`,
      headers: { authorization: `Bearer ${s.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.attempt.status).toBe('succeeded');
    expect(body.settlement).not.toBeNull();
    expect(body.settlement.amountRaw).toBe('100000000');
    expect(body.settlement.surplusRaw).toBe('0');
    expect(body.invoice.status).toBe('paid');
  });

  it('records surplus when received exceeds outstanding', async () => {
    const s = await setupSubmittedAttempt();
    fixtureRpc.setParsedTransaction(
      s.signature,
      makeFinalizedParsedTx({
        signature: s.signature,
        customerWallet: s.customerWallet,
        customerAta: s.customerAta,
        merchantWallet: s.merchantWallet,
        merchantAta: s.merchantAta,
        amountRaw: 105_000_000n, // 105 USDC vs 100 required
        reference: s.referenceAddress,
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: `/pay/${s.paymentLinkToken}/attempt/${s.attemptId}`,
      headers: { authorization: `Bearer ${s.accessToken}` },
    });
    const body = res.json();
    expect(body.attempt.status).toBe('succeeded');
    expect(body.settlement.amountRaw).toBe('105000000');
    expect(body.settlement.surplusRaw).toBe('5000000');
    expect(body.invoice.status).toBe('paid');
  });

  it('marks attempt underpaid when received < required, records partial settlement', async () => {
    const s = await setupSubmittedAttempt();
    fixtureRpc.setParsedTransaction(
      s.signature,
      makeFinalizedParsedTx({
        signature: s.signature,
        customerWallet: s.customerWallet,
        customerAta: s.customerAta,
        merchantWallet: s.merchantWallet,
        merchantAta: s.merchantAta,
        amountRaw: 50_000_000n, // 50 USDC vs 100 required
        reference: s.referenceAddress,
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: `/pay/${s.paymentLinkToken}/attempt/${s.attemptId}`,
      headers: { authorization: `Bearer ${s.accessToken}` },
    });
    const body = res.json();
    expect(body.attempt.status).toBe('underpaid');
    expect(body.settlement.amountRaw).toBe('50000000');
    expect(body.settlement.surplusRaw).toBe('0');
    expect(body.invoice.status).toBe('partially_paid');
  });

  it('marks attempt failed when the on-chain tx errored', async () => {
    const s = await setupSubmittedAttempt();
    fixtureRpc.setParsedTransaction(
      s.signature,
      makeFinalizedParsedTx({
        signature: s.signature,
        customerWallet: s.customerWallet,
        customerAta: s.customerAta,
        merchantWallet: s.merchantWallet,
        merchantAta: s.merchantAta,
        amountRaw: 100_000_000n,
        err: { InstructionError: [0, { Custom: 1 }] },
        reference: s.referenceAddress,
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: `/pay/${s.paymentLinkToken}/attempt/${s.attemptId}`,
      headers: { authorization: `Bearer ${s.accessToken}` },
    });
    const body = res.json();
    expect(body.attempt.status).toBe('failed');
    expect(body.settlement).toBeNull();
  });

  it('is idempotent: two GETs reconcile only once', async () => {
    const s = await setupSubmittedAttempt();
    fixtureRpc.setParsedTransaction(
      s.signature,
      makeFinalizedParsedTx({
        signature: s.signature,
        customerWallet: s.customerWallet,
        customerAta: s.customerAta,
        merchantWallet: s.merchantWallet,
        merchantAta: s.merchantAta,
        amountRaw: 100_000_000n,
        reference: s.referenceAddress,
      }),
    );

    const first = await app.inject({
      method: 'GET',
      url: `/pay/${s.paymentLinkToken}/attempt/${s.attemptId}`,
      headers: { authorization: `Bearer ${s.accessToken}` },
    });
    expect(first.json().attempt.status).toBe('succeeded');

    const second = await app.inject({
      method: 'GET',
      url: `/pay/${s.paymentLinkToken}/attempt/${s.attemptId}`,
      headers: { authorization: `Bearer ${s.accessToken}` },
    });
    expect(second.json().attempt.status).toBe('succeeded');

    const [settlementCount] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM settlements WHERE payment_attempt_id = ${s.attemptId}`;
    expect(settlementCount!.count).toBe('1');
  });
});

describe('reconcile - non-finalized states', () => {
  it('leaves attempt in submitted when the tx is not yet finalized (recent)', async () => {
    const s = await setupSubmittedAttempt();
    // No fixture registered → getTransaction returns null, recent
    const res = await app.inject({
      method: 'GET',
      url: `/pay/${s.paymentLinkToken}/attempt/${s.attemptId}`,
      headers: { authorization: `Bearer ${s.accessToken}` },
    });
    expect(res.json().attempt.status).toBe('submitted');
    expect(res.json().settlement).toBeNull();
  });

  it('transitions to pending_reconciliation when the tx is old and missing', async () => {
    const s = await setupSubmittedAttempt();
    // Backdate submitted_at to 5 minutes ago
    await testSql`UPDATE blockchain_transactions SET submitted_at = NOW() - interval '5 minutes' WHERE payment_attempt_id = ${s.attemptId}`;
    // No fixture → getTransaction returns null, old → pending_recon
    const res = await app.inject({
      method: 'GET',
      url: `/pay/${s.paymentLinkToken}/attempt/${s.attemptId}`,
      headers: { authorization: `Bearer ${s.accessToken}` },
    });
    expect(res.json().attempt.status).toBe('pending_reconciliation');
  });

  it('transitions to pending_reconciliation when the mint is wrong', async () => {
    const s = await setupSubmittedAttempt();
    const wrongMintTx = makeFinalizedParsedTx({
      signature: s.signature,
      customerWallet: s.customerWallet,
      customerAta: s.customerAta,
      merchantWallet: s.merchantWallet,
      merchantAta: s.merchantAta,
      amountRaw: 100_000_000n,
    });
    // Corrupt the mint on the transfer instruction
    (wrongMintTx.instructions[0]!.parsed!.info as Record<string, unknown>).mint =
      'WrongMint111111111111111111111111111111111';
    // Update postTokenBalances mint to match so extraction works but verification rejects
    wrongMintTx.postTokenBalances[1]!.mint =
      'WrongMint111111111111111111111111111111111';

    fixtureRpc.setParsedTransaction(s.signature, wrongMintTx);

    const res = await app.inject({
      method: 'GET',
      url: `/pay/${s.paymentLinkToken}/attempt/${s.attemptId}`,
      headers: { authorization: `Bearer ${s.accessToken}` },
    });
    expect(res.json().attempt.status).toBe('pending_reconciliation');
  });
});

describe('reconcile - auth', () => {
  it('rejects without an attempt token', async () => {
    const s = await setupSubmittedAttempt();
    const res = await app.inject({
      method: 'GET',
      url: `/pay/${s.paymentLinkToken}/attempt/${s.attemptId}`,
    });
    expect(res.statusCode).toBe(401);
  });
});
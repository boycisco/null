import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { getTransactionDecoder, getTransactionEncoder, type Transaction } from '@solana/kit';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createInvoice } from '../src/invoices/service.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';

const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;
let fixtureRpc: FixtureSolanaRpc;

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots, idempotency_keys CASCADE`;
}

let merchantSeed = 0;
let customerSeed = 1000;

function makeKeypair(seed: number): { priv: Uint8Array; pubkey: string } {
  const priv = new Uint8Array(32).fill(seed);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  return { priv, pubkey };
}

async function setupInvoiceForCustomer(customerWallet: string): Promise<{
  paymentLinkToken: string;
  invoiceId: string;
  merchantWallet: string;
}> {
  merchantSeed++;
  const merchantKp = makeKeypair(merchantSeed);
  const merchantWallet = merchantKp.pubkey;

  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${merchantWallet}, NOW(), true)`;
  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${merchantWallet}, NOW(), true)`;

  const { invoice, paymentLinkToken } = await createInvoice({
    userId: u!.id,
    merchantId: m!.id,
    amountMinor: 10000n,
    provider,
  });

  void customerWallet;
  return { paymentLinkToken, invoiceId: invoice.id, merchantWallet };
}

async function getUsdcTokenId(): Promise<string> {
  const [row] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;
  return row!.id;
}

/**
 * Sign the base64 wire transaction returned by /prepare. The message bytes
 * are exactly what the backend committed to. This is what a real frontend
 * would do: send the message to the wallet, wallet signs messageBytes,
 * frontend substitutes the signature into the wire and submits.
 */
async function signPreparedMessage(args: {
  messageBase64: string;
  customerPriv: Uint8Array;
  customerWallet: string;
}): Promise<{ signedBase64: string; signature: string }> {
  const wireBytes = Buffer.from(args.messageBase64, 'base64');
  const tx = getTransactionDecoder().decode(new Uint8Array(wireBytes));
  const messageBytes = new Uint8Array(tx.messageBytes);
  const sig = ed25519.sign(messageBytes, args.customerPriv);
  const signature = bs58.encode(sig);
  const signedTx = {
    ...tx,
    signatures: { [args.customerWallet]: sig },
  } as unknown as Transaction;
  const signedWire = getTransactionEncoder().encode(signedTx);
  return {
    signedBase64: Buffer.from(signedWire).toString('base64'),
    signature,
  };
}

interface PreparedAttempt {
  paymentLinkToken: string;
  attemptId: string;
  accessToken: string;
  messageBase64: string;
  customerKp: { priv: Uint8Array; pubkey: string };
}

async function setupPreparedAttempt(): Promise<PreparedAttempt> {
  customerSeed++;
  const customerKp = makeKeypair(customerSeed);

  const { paymentLinkToken } = await setupInvoiceForCustomer(customerKp.pubkey);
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

  const prepRes = await app.inject({
    method: 'POST',
    url: `/pay/${paymentLinkToken}/attempt/${attemptRes.attempt.id}/prepare`,
    headers: { authorization: `Bearer ${attemptRes.accessToken}` },
  });
  if (prepRes.statusCode !== 200) {
    throw new Error(`prepare failed: ${prepRes.statusCode} ${prepRes.body}`);
  }
  const { messageBase64 } = prepRes.json();

  return {
    paymentLinkToken,
    attemptId: attemptRes.attempt.id,
    accessToken: attemptRes.accessToken,
    messageBase64,
    customerKp,
  };
}

async function setupPreparedAndSigned(): Promise<
  PreparedAttempt & { signedBase64: string; signature: string }
> {
  const prepared = await setupPreparedAttempt();
  const { signedBase64, signature } = await signPreparedMessage({
    messageBase64: prepared.messageBase64,
    customerPriv: prepared.customerKp.priv,
    customerWallet: prepared.customerKp.pubkey,
  });
  return { ...prepared, signedBase64, signature };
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

describe('submit - auth', () => {
  it('rejects without a bearer token', async () => {
    const setup = await setupPreparedAndSigned();
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${setup.paymentLinkToken}/attempt/${setup.attemptId}/submit`,
      payload: { signedTransactionBase64: setup.signedBase64 },
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects when the attempt token belongs to a different attempt', async () => {
    const a = await setupPreparedAndSigned();
    const b = await setupPreparedAndSigned();
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${a.paymentLinkToken}/attempt/${a.attemptId}/submit`,
      headers: { authorization: `Bearer ${b.accessToken}` },
      payload: { signedTransactionBase64: a.signedBase64 },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('submit - signature validation', () => {
  it('rejects malformed base64 with 400', async () => {
    const setup = await setupPreparedAndSigned();
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${setup.paymentLinkToken}/attempt/${setup.attemptId}/submit`,
      headers: { authorization: `Bearer ${setup.accessToken}` },
      payload: { signedTransactionBase64: 'not base64 @@' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a fee-payer mismatch with 400', async () => {
    const setup = await setupPreparedAttempt();
    const wrongKp = makeKeypair(9999);
    // Sign the CORRECT message but with the WRONG key. Fee payer derived
    // from the signatures map will be wrongKp — mismatch with the attempt's
    // customerWallet → reject.
    const { signedBase64 } = await signPreparedMessage({
      messageBase64: setup.messageBase64,
      customerPriv: wrongKp.priv,
      customerWallet: wrongKp.pubkey,
    });
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${setup.paymentLinkToken}/attempt/${setup.attemptId}/submit`,
      headers: { authorization: `Bearer ${setup.accessToken}` },
      payload: { signedTransactionBase64: signedBase64 },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('submit - gate', () => {
  it('returns 503 when live submission is disabled, with no DB writes', async () => {
    const gatedApp = await buildApp({
      logLevel: 'silent',
      provider,
      rpc: fixtureRpc,
      enableLiveSubmission: false,
    });
    try {
      const setup = await setupPreparedAndSigned();

      const res = await gatedApp.inject({
        method: 'POST',
        url: `/pay/${setup.paymentLinkToken}/attempt/${setup.attemptId}/submit`,
        headers: { authorization: `Bearer ${setup.accessToken}` },
        payload: { signedTransactionBase64: setup.signedBase64 },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('LIVE_SUBMISSION_DISABLED');

      const [txRow] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM blockchain_transactions`;
      expect(txRow!.count).toBe('0');

      const [attRow] = await testSql<[{ status: string }]>`SELECT status FROM payment_attempts WHERE id = ${setup.attemptId}`;
      expect(attRow!.status).toBe('awaiting_signature');
    } finally {
      await gatedApp.close();
    }
  });
});

describe('submit - success', () => {
  it('accepts a valid prepared+signed transaction and broadcasts via fixture', async () => {
    const setup = await setupPreparedAndSigned();

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${setup.paymentLinkToken}/attempt/${setup.attemptId}/submit`,
      headers: { authorization: `Bearer ${setup.accessToken}` },
      payload: { signedTransactionBase64: setup.signedBase64 },
    });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.signature).toBe(setup.signature);
    expect(body.broadcast).toBe(true);
    expect(body.replayed).toBe(false);

    const [txRow] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM blockchain_transactions WHERE payment_attempt_id = ${setup.attemptId}`;
    expect(txRow!.count).toBe('1');

    const [attRow] = await testSql<[{ status: string }]>`SELECT status FROM payment_attempts WHERE id = ${setup.attemptId}`;
    expect(attRow!.status).toBe('submitted');

    expect(fixtureRpc.sentTransactions).toHaveLength(1);
    expect(fixtureRpc.sentTransactions[0]).toBe(setup.signedBase64);
  });

  it('reports broadcast: false when the RPC throws', async () => {
    const setup = await setupPreparedAndSigned();
    fixtureRpc.broadcastError = new Error('simulated RPC failure');

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${setup.paymentLinkToken}/attempt/${setup.attemptId}/submit`,
      headers: { authorization: `Bearer ${setup.accessToken}` },
      payload: { signedTransactionBase64: setup.signedBase64 },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json().broadcast).toBe(false);

    const [attRow] = await testSql<[{ status: string }]>`SELECT status FROM payment_attempts WHERE id = ${setup.attemptId}`;
    expect(attRow!.status).toBe('submitted');
  });
});

describe('submit - idempotency and conflicts', () => {
  it('replays on resubmit of the same signature', async () => {
    const setup = await setupPreparedAndSigned();

    const first = await app.inject({
      method: 'POST',
      url: `/pay/${setup.paymentLinkToken}/attempt/${setup.attemptId}/submit`,
      headers: { authorization: `Bearer ${setup.accessToken}` },
      payload: { signedTransactionBase64: setup.signedBase64 },
    });
    expect(first.statusCode).toBe(202);
    expect(first.json().replayed).toBe(false);
    expect(fixtureRpc.sentTransactions).toHaveLength(1);

    const second = await app.inject({
      method: 'POST',
      url: `/pay/${setup.paymentLinkToken}/attempt/${setup.attemptId}/submit`,
      headers: { authorization: `Bearer ${setup.accessToken}` },
      payload: { signedTransactionBase64: setup.signedBase64 },
    });
    expect(second.statusCode).toBe(202);
    expect(second.json().replayed).toBe(true);
    expect(fixtureRpc.sentTransactions).toHaveLength(1);

    const [txRow] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM blockchain_transactions WHERE payment_attempt_id = ${setup.attemptId}`;
    expect(txRow!.count).toBe('1');
  });

  it('rejects a second different signature with 400 (AUD-001 hash mismatch)', async () => {
    const setup = await setupPreparedAndSigned();

    const first = await app.inject({
      method: 'POST',
      url: `/pay/${setup.paymentLinkToken}/attempt/${setup.attemptId}/submit`,
      headers: { authorization: `Bearer ${setup.accessToken}` },
      payload: { signedTransactionBase64: setup.signedBase64 },
    });
    expect(first.statusCode).toBe(202);

    const second = await app.inject({
      method: 'POST',
      url: `/pay/${setup.paymentLinkToken}/attempt/${setup.attemptId}/submit`,
      headers: { authorization: `Bearer ${setup.accessToken}` },
      payload: { signedTransactionBase64: 'AAAA' },
    });
    expect([400, 409]).toContain(second.statusCode);
  });
});
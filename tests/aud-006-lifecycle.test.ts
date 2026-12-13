import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';

const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;
let fixtureRpc: FixtureSolanaRpc;

let seed = 100;
function makeKeypair(): { pubkey: string; sign: (m: string) => string } {
  seed++;
  const priv = new Uint8Array(32).fill(seed);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  return {
    pubkey,
    sign: (m: string) =>
      bs58.encode(ed25519.sign(new TextEncoder().encode(m), priv)),
  };
}

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots, idempotency_keys CASCADE`;
}

async function walletAuth(kp: {
  pubkey: string;
  sign: (m: string) => string;
}): Promise<{ sessionToken: string; userId: string }> {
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
  const body = verify.json();
  return { sessionToken: body.sessionToken, userId: body.userId };
}

interface TestContext {
  sessionToken: string;
  merchantId: string;
  invoiceId: string;
  paymentLinkToken: string;
  merchantKp: { pubkey: string; sign: (m: string) => string };
}

async function setupInvoice(args?: {
  backdateInvoiceExpiry?: boolean;
}): Promise<TestContext> {
  const merchantKp = makeKeypair();
  const { sessionToken, userId } = await walletAuth(merchantKp);

  const createMerchant = await app.inject({
    method: 'POST',
    url: '/merchants',
    headers: { authorization: `Bearer ${sessionToken}` },
    payload: { name: `Test Shop ${seed}`, defaultCurrency: 'USD' },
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

  if (args?.backdateInvoiceExpiry) {
    await testSql`UPDATE invoices SET expires_at = NOW() - interval '1 minute' WHERE id = ${invoice.id}`;
  }

  void userId;
  return {
    sessionToken,
    merchantId: merchant.id,
    invoiceId: invoice.id,
    paymentLinkToken: invoice.paymentLinkToken,
    merchantKp,
  };
}

async function getUsdcTokenId(): Promise<string> {
  const [row] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;
  return row!.id;
}

async function createQuote(
  ctx: TestContext,
): Promise<{ quoteId: string }> {
  const usdcId = await getUsdcTokenId();
  const quote = (
    await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })
  ).json();
  return { quoteId: quote.id };
}

async function createAttempt(
  ctx: TestContext,
  quoteId: string,
): Promise<{ attemptId: string; accessToken: string }> {
  const customerKp = makeKeypair();
  const res = await app.inject({
    method: 'POST',
    url: `/pay/${ctx.paymentLinkToken}/quote/${quoteId}/attempt`,
    payload: { customerWallet: customerKp.pubkey },
  });
  const body = res.json();
  return { attemptId: body.attempt.id, accessToken: body.accessToken };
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
afterEach(cleanState);
afterAll(async () => {
  await app.close();
  await testSql.end();
});

describe('AUD-006: quote consumption', () => {
  it('marks the quote consumed when an attempt is created', async () => {
    const ctx = await setupInvoice();
    const { quoteId } = await createQuote(ctx);
    await createAttempt(ctx, quoteId);

    const [row] = await testSql<[{ status: string }]>`SELECT status FROM quotes WHERE id = ${quoteId}`;
    expect(row!.status).toBe('consumed');
  });

  it('rejects a second attempt from the same consumed quote', async () => {
    const ctx = await setupInvoice();
    const { quoteId } = await createQuote(ctx);
    await createAttempt(ctx, quoteId);

    const customerKp = makeKeypair();
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/quote/${quoteId}/attempt`,
      payload: { customerWallet: customerKp.pubkey },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('QUOTE_ALREADY_CONSUMED');
  });
});

describe('AUD-006: double-pay attack prevention', () => {
  it('rejects a second attempt when invoice is already paid (simulated via direct DB update)', async () => {
    const ctx = await setupInvoice();
    const { quoteId: quoteA } = await createQuote(ctx);
    const { quoteId: quoteB } = await createQuote(ctx);
    await createAttempt(ctx, quoteA);

    // Simulate invoice becoming paid (as would happen via settlement).
    await testSql`UPDATE invoices SET status = 'paid' WHERE id = ${ctx.invoiceId}`;

    const customerKp = makeKeypair();
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/quote/${quoteB}/attempt`,
      payload: { customerWallet: customerKp.pubkey },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INVOICE_NOT_PAYABLE');
  });

  it('rejects a second attempt when invoice is cancelled', async () => {
    const ctx = await setupInvoice();
    const { quoteId: quoteA } = await createQuote(ctx);
    const { quoteId: quoteB } = await createQuote(ctx);
    await createAttempt(ctx, quoteA);

    await testSql`UPDATE invoices SET status = 'cancelled' WHERE id = ${ctx.invoiceId}`;

    const customerKp = makeKeypair();
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/quote/${quoteB}/attempt`,
      payload: { customerWallet: customerKp.pubkey },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INVOICE_NOT_PAYABLE');
  });

  it('rejects attempt creation when invoice is already expired (time-based)', async () => {
    const ctx = await setupInvoice({ backdateInvoiceExpiry: true });
    // Quote creation itself will fail — invoice is expired. That's fine;
    // it proves the same guard fires earlier.
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/quote`,
      payload: { paymentTokenId: await getUsdcTokenId() },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVOICE_EXPIRED');
  });
});

describe('AUD-006: /prepare and /submit lifecycle guards', () => {
  it('rejects /prepare when the invoice has been cancelled', async () => {
    const ctx = await setupInvoice();
    const { quoteId } = await createQuote(ctx);
    const { attemptId, accessToken } = await createAttempt(ctx, quoteId);

    await testSql`UPDATE invoices SET status = 'cancelled' WHERE id = ${ctx.invoiceId}`;

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/attempt/${attemptId}/prepare`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INVOICE_NOT_PAYABLE');
  });

  it('rejects /prepare when the attempt has expired', async () => {
    const ctx = await setupInvoice();
    const { quoteId } = await createQuote(ctx);
    const { attemptId, accessToken } = await createAttempt(ctx, quoteId);

    await testSql`UPDATE payment_attempts SET expires_at = NOW() - interval '1 minute' WHERE id = ${attemptId}`;

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/attempt/${attemptId}/prepare`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('ATTEMPT_EXPIRED');
  });

  it('rejects /prepare when the quote has expired', async () => {
    const ctx = await setupInvoice();
    const { quoteId } = await createQuote(ctx);
    const { attemptId, accessToken } = await createAttempt(ctx, quoteId);

    await testSql`UPDATE quotes SET expires_at = NOW() - interval '1 minute' WHERE id = ${quoteId}`;

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/attempt/${attemptId}/prepare`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('QUOTE_EXPIRED');
  });

  it('rejects /submit when the invoice was cancelled after prepare', async () => {
    const ctx = await setupInvoice();
    const { quoteId } = await createQuote(ctx);
    const { attemptId, accessToken } = await createAttempt(ctx, quoteId);

    // Prepare first to get a valid message.
    const prep = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/attempt/${attemptId}/prepare`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(prep.statusCode).toBe(200);

    // Cancel the invoice between /prepare and /submit.
    await testSql`UPDATE invoices SET status = 'cancelled' WHERE id = ${ctx.invoiceId}`;

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${ctx.paymentLinkToken}/attempt/${attemptId}/submit`,
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { signedTransactionBase64: 'AAAA' },
    });
    // The invoice-status check fires before signature validation.
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INVOICE_NOT_PAYABLE');
  });
});

describe('AUD-006: cancelInvoice revokes payment link and cancels attempts', () => {
  it('revokes the payment link so checkout returns 404', async () => {
    const ctx = await setupInvoice();
    // Verify the link resolves first.
    const before = await app.inject({
      method: 'GET',
      url: `/pay/${ctx.paymentLinkToken}`,
    });
    expect(before.statusCode).toBe(200);

    // Cancel via the merchant API.
    const cancel = await app.inject({
      method: 'POST',
      url: `/invoices/${ctx.invoiceId}/cancel`,
      headers: { authorization: `Bearer ${ctx.sessionToken}` },
    });
    expect(cancel.statusCode).toBe(200);

    const after = await app.inject({
      method: 'GET',
      url: `/pay/${ctx.paymentLinkToken}`,
    });
    expect(after.statusCode).toBe(404);
  });

  it('cancels preparing/awaiting_signature attempts', async () => {
    const ctx = await setupInvoice();
    const { quoteId } = await createQuote(ctx);
    const { attemptId } = await createAttempt(ctx, quoteId);

    const cancel = await app.inject({
      method: 'POST',
      url: `/invoices/${ctx.invoiceId}/cancel`,
      headers: { authorization: `Bearer ${ctx.sessionToken}` },
    });
    expect(cancel.statusCode).toBe(200);

    const [row] = await testSql<[{ status: string }]>`SELECT status FROM payment_attempts WHERE id = ${attemptId}`;
    expect(row!.status).toBe('expired');
  });
});
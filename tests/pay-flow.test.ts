import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createInvoice } from '../src/invoices/service.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';
import { StaticSwapProvider } from '../src/swaps/static.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

const CUSTOMER = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;
let walletSeed = 0;

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
}

async function setupInvoice(): Promise<{ paymentLinkToken: string; invoiceId: string }> {
  walletSeed++;
  const priv = new Uint8Array(32).fill(walletSeed);
  const address = bs58.encode(ed25519.getPublicKey(priv));

  const [u] = await testSql<[{ id: string }]>`INSERT INTO users DEFAULT VALUES RETURNING id`;
  await testSql`INSERT INTO user_wallets (user_id, network, address, verified_at, is_primary) VALUES (${u!.id}, 'mainnet-beta', ${address}, NOW(), true)`;
  const [m] = await testSql<[{ id: string }]>`INSERT INTO merchants (user_id, name, default_currency, status) VALUES (${u!.id}, 'Shop', 'USD', 'active') RETURNING id`;
  await testSql`INSERT INTO merchant_wallets (merchant_id, network, address, verified_at, is_primary) VALUES (${m!.id}, 'mainnet-beta', ${address}, NOW(), true)`;
  
  const { invoice, paymentLinkToken } = await createInvoice({
    userId: u!.id,
    merchantId: m!.id,
    amountMinor: 10000n,
    provider,
  });
  return { paymentLinkToken, invoiceId: invoice.id };
}

async function getUsdcTokenId(): Promise<string> {
  const [row] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'USDC' LIMIT 1`;
  return row!.id;
}

beforeAll(async () => {
  await seedReference();
  await cleanState();
  app = await buildApp({
    logLevel: 'silent',
    provider,
    rpc: new FixtureSolanaRpc({
      blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
      lastValidBlockHeight: 250_000_500,
    }),
    swapProvider: new StaticSwapProvider({
      inputMint: 'So11111111111111111111111111111111111111112',
      outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      inAmount: 5_000_000_000n,
      outAmount: 100_000_000n,
      otherAmountThreshold: 100_000_000n,
      slippageBps: 50,
    }),
  });
});
afterEach(cleanState);
afterAll(async () => {
  await app.close();
  await testSql.end();
});

describe('pay flow - quote', () => {
  it('creates a USDC quote', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.id).toBeTruthy();
    expect(body.inputAmountRaw).toBe('100000000');
    expect(body.expectedOutputRaw).toBe('100000000');
    expect(body.minimumOutputRaw).toBe('100000000');
    expect(body.status).toBe('active');
  });

  it('returns 404 for an unknown payment link', async () => {
    const usdcId = await getUsdcTokenId();
    const res = await app.inject({
      method: 'POST',
      url: '/pay/ThisDoesNotExistAtAll1234567890123456789/quote',
      payload: { paymentTokenId: usdcId },
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns 400 for a bad paymentTokenId format', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: 'not-a-uuid' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 409 for a paid invoice', async () => {
    const { paymentLinkToken, invoiceId } = await setupInvoice();
    await testSql`UPDATE invoices SET status = 'paid' WHERE id = ${invoiceId}`;
    const usdcId = await getUsdcTokenId();
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    });
    expect([400, 409]).toContain(res.statusCode);
  });

  it('returns 400 for an expired invoice', async () => {
    const { paymentLinkToken, invoiceId } = await setupInvoice();
    await testSql`UPDATE invoices SET expires_at = NOW() - interval '1 minute' WHERE id = ${invoiceId}`;
    const usdcId = await getUsdcTokenId();
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('pay flow - quote status', () => {
  it('returns 200 for a valid quote', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })).json();
    const res = await app.inject({
      method: 'GET',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('active');
    expect(res.json().isExpired).toBe(false);
  });

  it('reports expired for a quote whose expires_at is past', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })).json();
    await testSql`UPDATE quotes SET expires_at = NOW() - interval '1 second' WHERE id = ${quote.id}`;
    const res = await app.inject({
      method: 'GET',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().isExpired).toBe(true);
    expect(res.json().status).toBe('expired');
  });

  it('returns 404 when the quote belongs to a different payment link', async () => {
    const a = await setupInvoice();
    const b = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${a.paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })).json();
    const res = await app.inject({
      method: 'GET',
      url: `/pay/${b.paymentLinkToken}/quote/${quote.id}`,
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('pay flow - attempt', () => {
  it('creates an attempt and returns an access token', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })).json();

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: CUSTOMER },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.attempt.status).toBe('preparing');
    expect(body.attempt.quoteId).toBe(quote.id);
    expect(body.accessToken).toBeTruthy();
    expect(body.accessTokenExpiresAt).toBeTruthy();

    const [row] = await testSql<[{ count: string }]>`
      SELECT COUNT(*)::text AS count FROM payment_attempt_tokens
      WHERE payment_attempt_id = ${body.attempt.id}
    `;
    expect(row!.count).toBe('1');
  });

  it('rejects a second attempt on the same quote', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })).json();

    await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: CUSTOMER },
    });

    const second = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: CUSTOMER },
    });
    expect(second.statusCode).toBe(409);
  });

  it('rejects an invalid customer wallet', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })).json();
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: 'not-a-wallet' },
    });
    expect([400]).toContain(res.statusCode);
  });

  it('rejects an expired quote', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })).json();
    await testSql`UPDATE quotes SET expires_at = NOW() - interval '1 second' WHERE id = ${quote.id}`;
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: CUSTOMER },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('pay flow - checkout includes progress', () => {
  it('includes outstandingTargetRaw and null activeAttempt initially', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const res = await app.inject({
      method: 'GET',
      url: `/pay/${paymentLinkToken}`,
    });
    const body = res.json();
    expect(body.outstandingTargetRaw).toBe('100000000');
    expect(body.activeAttempt).toBeNull();
  });

  it('includes activeAttempt after an attempt is created', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })).json();
    const attempt = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: CUSTOMER },
    })).json();

    const checkout = await app.inject({
      method: 'GET',
      url: `/pay/${paymentLinkToken}`,
    });
    const body = checkout.json();
    expect(body.activeAttempt).not.toBeNull();
    // AUD-026: internal attempt UUID is not disclosed on the public payload.
    expect(body.activeAttempt.id).toBeUndefined();
    expect(body.activeAttempt.expiresAt).toBeTruthy();
    void attempt;
  });
});

describe('pay flow - prepare transaction', () => {
  it('returns an unsigned message with a summary for an awaiting_signature attempt', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })).json();
    const attemptRes = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: CUSTOMER },
    })).json();
    const { attempt, accessToken } = attemptRes;

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/attempt/${attempt.id}/prepare`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.messageBase64).toBeTruthy();
    expect(body.summary.from).toBe(CUSTOMER);
    expect(body.summary.mint).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    expect(body.summary.amountRaw).toBe('100000000');
    expect(body.summary.network).toBe('mainnet-beta');
  });

  it('rejects prepare without an attempt token', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })).json();
    const attemptRes = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: CUSTOMER },
    })).json();

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/attempt/${attemptRes.attempt.id}/prepare`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects prepare for an attempt that has already moved past awaiting_signature', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: usdcId },
    })).json();
    const attemptRes = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: CUSTOMER },
    })).json();
    
    await testSql`UPDATE payment_attempts SET status = 'submitted' WHERE id = ${attemptRes.attempt.id}`;

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/attempt/${attemptRes.attempt.id}/prepare`,
      headers: { authorization: `Bearer ${attemptRes.accessToken}` },
    });
    expect(res.statusCode).toBe(409);
  });
});

describe('pay flow - swap provider', () => {
  it('creates a SOL quote via swap provider', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const [solToken] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'SOL' LIMIT 1`;
    
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: solToken!.id },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.inputAmountRaw).toBe('5000000000');
    expect(body.expectedOutputRaw).toBe('100000000');
    expect(body.minimumOutputRaw).toBe('100000000');
    expect(body.provider).toBe('static-swap');
  });

  it('prepares a swap transaction for a SOL attempt', async () => {
    const { paymentLinkToken } = await setupInvoice();
    const [solToken] = await testSql<[{ id: string }]>`SELECT id FROM payment_tokens WHERE network = 'mainnet-beta' AND symbol = 'SOL' LIMIT 1`;
    
    const quote = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote`,
      payload: { paymentTokenId: solToken!.id },
    })).json();

    const attemptRes = (await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
      payload: { customerWallet: CUSTOMER },
    })).json();

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/attempt/${attemptRes.attempt.id}/prepare`,
      headers: { authorization: `Bearer ${attemptRes.accessToken}` },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.messageBase64).toBeTruthy();
    expect(body.summary.inputMint).toBe('So11111111111111111111111111111111111111112');
    expect(body.summary.outputMint).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    expect(body.summary.inputAmountRaw).toBe('5000000000');
    expect(body.summary.minimumOutputRaw).toBe('100000000');
  });
});

describe('AUD-014 fix: direct USDC prepare auto-detects merchant ATA', () => {
  it('includes ATA create when merchant has no USDC ATA (client omits includeAtaCreate)', async () => {
    const { paymentLinkToken } = await setupInvoice();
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
        payload: { customerWallet: CUSTOMER },
      })
    ).json();

    // No includeAtaCreate in request body — same as the delivered frontend
    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/attempt/${attemptRes.attempt.id}/prepare`,
      headers: { authorization: `Bearer ${attemptRes.accessToken}` },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    // Summary should show the ATA create was included
    expect(body.summary.ataCreatePayer).toBe(CUSTOMER);
    expect(body.summary.ataCreateRentLamports).toBe(2_039_280);
  });

  it('does NOT include ATA create when merchant ATA already exists', async () => {
    // Build an RPC that reports the merchant ATA as existing
    const existingAtaRpc = new FixtureSolanaRpc({
      blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
      lastValidBlockHeight: 250_000_500,
    });
    // Pre-mark all account existence checks as true (i.e., ATA exists)
    const originalGetAccountExists = existingAtaRpc.getAccountExists.bind(existingAtaRpc);
    (existingAtaRpc as unknown as { getAccountExists: (a: string) => Promise<boolean | null> }).getAccountExists = async (_addr: string) => true;

    const appWithExistingAta = await buildApp({
      logLevel: 'silent',
      provider,
      rpc: existingAtaRpc,
      swapProvider: new StaticSwapProvider({
        inputMint: 'So11111111111111111111111111111111111111112',
        outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        inAmount: 5_000_000_000n,
        outAmount: 100_000_000n,
        otherAmountThreshold: 100_000_000n,
        slippageBps: 50,
      }),
    });

    const { paymentLinkToken } = await setupInvoice();
    const usdcId = await getUsdcTokenId();

    const quote = (
      await appWithExistingAta.inject({
        method: 'POST',
        url: `/pay/${paymentLinkToken}/quote`,
        payload: { paymentTokenId: usdcId },
      })
    ).json();
    const attemptRes = (
      await appWithExistingAta.inject({
        method: 'POST',
        url: `/pay/${paymentLinkToken}/quote/${quote.id}/attempt`,
        payload: { customerWallet: CUSTOMER },
      })
    ).json();

    const res = await appWithExistingAta.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/attempt/${attemptRes.attempt.id}/prepare`,
      headers: { authorization: `Bearer ${attemptRes.accessToken}` },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    // Summary should show ATA create was NOT included (saves ~50 CU + no rent)
    expect(body.summary.ataCreatePayer).toBeNull();
    expect(body.summary.ataCreateRentLamports).toBeNull();

    await appWithExistingAta.close();
    void originalGetAccountExists;
  });

  it('client cannot force-exclude ATA create when merchant has no ATA', async () => {
    const { paymentLinkToken } = await setupInvoice();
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
        payload: { customerWallet: CUSTOMER },
      })
    ).json();

    const res = await app.inject({
      method: 'POST',
      url: `/pay/${paymentLinkToken}/attempt/${attemptRes.attempt.id}/prepare`,
      headers: { authorization: `Bearer ${attemptRes.accessToken}` },
      payload: { includeAtaCreate: false }, // client tries to force-exclude
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    // Backend overrides the client's `false` because the ATA is missing
    expect(body.summary.ataCreatePayer).toBe(CUSTOMER);
  });
});
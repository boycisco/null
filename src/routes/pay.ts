import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  invoices,
  paymentLinks,
  paymentTokens,
  settlements,
} from '../db/schema.js';
import { ConflictError, NotFoundError, UnauthorizedError } from '../errors.js';
import { logger } from '../logger.js';
import { parseOrThrow } from '../http/validate.js';
import {
  createPaymentAttempt,
  getAttemptReference,
  getPaymentAttempt,
} from '../payments/attempts.js';
import {
  issueAttemptToken,
  verifyAttemptToken,
} from '../payments/attempt-tokens.js';
import { resolveCheckout } from '../payments/checkout.js';
import { hashPaymentLinkToken } from '../payments/links.js';
import { reconcileAttempt } from '../payments/reconcile.js';
import { shouldReconcile } from '../payments/reconcile-cooldown.js';
import { settlementToJson } from '../payments/settlement.js';
import { markPrepared } from '../payments/state-machine.js';
import { submitSignedTransaction } from '../payments/submit.js';
import { createQuote, getQuote, quoteToJson } from '../quotes/service.js';
import { deriveAta } from '../solana/usdc-account.js';
import {
  buildDirectUsdcTransferPlan,
  buildSwapTransactionPlan,
} from '../solana/tx-builder.js';
import type { SwapQuote } from '../swaps/types.js';

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{20,100}$/;
const uuidSchema = z.string().uuid();

const quoteBody = z.object({ paymentTokenId: z.string().uuid() });
const attemptBody = z.object({ customerWallet: z.string().min(32).max(44) });
const submitBody = z.object({
  signedTransactionBase64: z.string().min(1).max(2048),
});
const prepareBody = z.object({
  includeAtaCreate: z.boolean().optional(),
});

async function resolveInvoiceIdFromToken(
  token: string,
): Promise<string | null> {
  if (!BASE58_RE.test(token)) return null;
  const tokenHash = hashPaymentLinkToken(token);
  const [row] = await db
    .select({ invoiceId: paymentLinks.invoiceId })
    .from(paymentLinks)
    .where(
      and(
        eq(paymentLinks.tokenHash, tokenHash),
        isNull(paymentLinks.revokedAt),
      ),
    )
    .limit(1);
  return row?.invoiceId ?? null;
}

async function requireAttemptAccess(
  request: { headers: { authorization?: string } },
  attemptId: string,
): Promise<void> {
  const auth = request.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    throw new UnauthorizedError('missing attempt access token', 'MISSING_AUTH');
  }
  const token = auth.slice('Bearer '.length).trim();
  const verified = await verifyAttemptToken(token);
  if (verified.attemptId !== attemptId) {
    throw new UnauthorizedError(
      'attempt token does not match this attempt',
      'ATTEMPT_TOKEN_MISMATCH',
    );
  }
}

export async function registerPayRoutes(app: FastifyInstance): Promise<void> {
  // GET /pay/:token — public checkout payload
  app.get('/pay/:token', async (request, reply) => {
    const { token } = request.params as { token: string };
    if (!BASE58_RE.test(token)) {
      reply.status(404).send({
        error: { code: 'NOT_FOUND', message: 'Payment link not found' },
      });
      return;
    }
    const result = await resolveCheckout(token);
    if (result.kind === 'not_found') {
      reply.status(404).send({
        error: { code: 'NOT_FOUND', message: 'Payment link not found' },
      });
      return;
    }
    if (result.kind === 'expired') {
      reply.status(410).send(result.payload);
      return;
    }
    reply.status(200).send(result.payload);
  });

  // POST /pay/:token/quote
  app.post(
    '/pay/:token/quote',
    {
      // AUD-013: quote creation hits external providers (CoinGecko/Jupiter)
      // and inserts a DB row. 30/min per IP still leaves headroom for
      // legitimate retries when a quote expires (60s TTL).
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
    const { token } = request.params as { token: string };
    const body = parseOrThrow(quoteBody, request.body);
    const invoiceId = await resolveInvoiceIdFromToken(token);
    if (!invoiceId) throw new NotFoundError('payment link not found');
    const quote = await createQuote({
      invoiceId,
      paymentTokenId: body.paymentTokenId,
      provider: app.provider,
      swapProvider: app.swapProvider,
    });
    reply.status(201).send({
      ...quoteToJson(quote),
      expiresAt: quote.expiresAt.toISOString(),
      createdAt: quote.createdAt.toISOString(),
    });
    },
  );

  // GET /pay/:token/quote/:quoteId
  app.get('/pay/:token/quote/:quoteId', async (request, reply) => {
    const { token, quoteId } = request.params as {
      token: string;
      quoteId: string;
    };
    if (!uuidSchema.safeParse(quoteId).success) {
      throw new NotFoundError('quote not found');
    }
    const invoiceId = await resolveInvoiceIdFromToken(token);
    if (!invoiceId) throw new NotFoundError('payment link not found');
    const quote = await getQuote(quoteId);
    if (quote.invoiceId !== invoiceId) {
      throw new NotFoundError('quote not found');
    }
    const isExpired =
      quote.status === 'active' && quote.expiresAt.getTime() <= Date.now();
    reply.status(200).send({
      ...quoteToJson(quote),
      status: isExpired ? 'expired' : quote.status,
      isExpired,
    });
  });

  // POST /pay/:token/quote/:quoteId/attempt
  app.post(
    '/pay/:token/quote/:quoteId/attempt',
    {
      // AUD-013: same class of abuse surface as quote creation, plus it
      // consumes the quote (irreversible).
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
    const { token, quoteId } = request.params as {
      token: string;
      quoteId: string;
    };
    if (!uuidSchema.safeParse(quoteId).success) {
      throw new NotFoundError('quote not found');
    }
    const body = parseOrThrow(attemptBody, request.body);
    const invoiceId = await resolveInvoiceIdFromToken(token);
    if (!invoiceId) throw new NotFoundError('payment link not found');

    const quote = await getQuote(quoteId);
    if (quote.invoiceId !== invoiceId) {
      throw new NotFoundError('quote not found');
    }

    const attempt = await createPaymentAttempt({
      quoteId,
      customerWallet: body.customerWallet,
    });
    const issuedToken = await issueAttemptToken({ attemptId: attempt.id });

    reply.status(201).send({
      attempt: {
        id: attempt.id,
        invoiceId: attempt.invoiceId,
        quoteId: attempt.quoteId,
        customerWallet: attempt.customerWallet,
        inputAmountRaw: attempt.inputAmountRaw,
        minimumOutputRaw: attempt.minimumOutputRaw,
        status: attempt.status,
        expiresAt: attempt.expiresAt.toISOString(),
        createdAt: attempt.createdAt.toISOString(),
      },
      accessToken: issuedToken.token,
      accessTokenExpiresAt: issuedToken.expiresAt.toISOString(),
    });
    },
  );

  // GET /pay/:token/attempt/:attemptId — status poll (auto-reconciles)
  app.get('/pay/:token/attempt/:attemptId', async (request, reply) => {
    const { token, attemptId } = request.params as {
      token: string;
      attemptId: string;
    };
    if (!uuidSchema.safeParse(attemptId).success) {
      throw new NotFoundError('payment attempt not found');
    }
    await requireAttemptAccess(request, attemptId);

    const invoiceId = await resolveInvoiceIdFromToken(token);
    if (!invoiceId) throw new NotFoundError('payment link not found');

    let attempt = await getPaymentAttempt(attemptId);
    if (attempt.invoiceId !== invoiceId) {
      throw new NotFoundError('payment attempt not found');
    }

    if (attempt.status === 'submitted' || attempt.status === 'confirming') {
      // AUD-021: cooldown gate prevents rapid polling from RPC-amplifying.
      // A single 5s window matches the customer checkout UX poll cadence.
      if (shouldReconcile(`attempt:${attemptId}`)) {
        try {
          await reconcileAttempt({ attemptId, rpc: app.rpc });
          attempt = await getPaymentAttempt(attemptId);
        } catch (err) {
          // AUD-020: log opportunistic reconcile failures so they're
          // visible without breaking the HTTP contract. The background
          // worker retries; the customer sees current state.
          logger.warn(
            {
              attemptId,
              err: err instanceof Error ? err.message : String(err),
            },
            'GET /pay/:token/attempt/:id: opportunistic reconcile failed; returning current state',
          );
        }
      }
    }

    const [settlementRow] = await db
      .select()
      .from(settlements)
      .where(eq(settlements.paymentAttemptId, attemptId))
      .limit(1);

    const [invoiceRow] = await db
      .select({ status: invoices.status })
      .from(invoices)
      .where(eq(invoices.id, attempt.invoiceId))
      .limit(1);

    reply.status(200).send({
      attempt: {
        id: attempt.id,
        status: attempt.status,
        customerWallet: attempt.customerWallet,
        inputAmountRaw: attempt.inputAmountRaw,
        minimumOutputRaw: attempt.minimumOutputRaw,
        expiresAt: attempt.expiresAt.toISOString(),
        createdAt: attempt.createdAt.toISOString(),
        updatedAt: attempt.updatedAt.toISOString(),
      },
      settlement: settlementRow
        ? settlementToJson({
            id: settlementRow.id,
            invoiceId: settlementRow.invoiceId,
            paymentAttemptId: settlementRow.paymentAttemptId,
            transactionId: settlementRow.transactionId,
            amountRaw: BigInt(settlementRow.amountRaw),
            outstandingBeforeRaw: BigInt(settlementRow.outstandingBeforeRaw),
            surplusRaw: BigInt(settlementRow.surplusRaw),
            invoiceStatusAfter:
              invoiceRow?.status === 'paid' ? 'paid' : 'partially_paid',
            verifiedAt: settlementRow.verifiedAt,
          })
        : null,
      invoice: {
        status: invoiceRow?.status ?? 'unknown',
      },
    });
  });

  // POST /pay/:token/attempt/:attemptId/prepare
  app.post('/pay/:token/attempt/:attemptId/prepare', async (request, reply) => {
    const { token, attemptId } = request.params as {
      token: string;
      attemptId: string;
    };
    if (!uuidSchema.safeParse(attemptId).success) {
      throw new NotFoundError('payment attempt not found');
    }
    await requireAttemptAccess(request, attemptId);

    const invoiceId = await resolveInvoiceIdFromToken(token);
    if (!invoiceId) throw new NotFoundError('payment link not found');

    const attempt = await getPaymentAttempt(attemptId);
    if (attempt.invoiceId !== invoiceId) {
      throw new NotFoundError('payment attempt not found');
    }

    // AUD-001: validate status only. The transition to awaiting_signature
    // (and hash persistence) happens atomically via markPrepared() AFTER
    // the transaction is successfully built. If the build fails, the
    // attempt status is unchanged.
    if (
      attempt.status !== 'preparing' &&
      attempt.status !== 'awaiting_signature'
    ) {
      throw new ConflictError(
        `cannot prepare a transaction for an attempt in status ${attempt.status}`,
        'ATTEMPT_NOT_PREPARABLE',
      );
    }

    const [invoiceRow] = await db
      .select({
        settlementMint: invoices.settlementMint,
        settlementNetwork: invoices.settlementNetwork,
        merchantId: invoices.merchantId,
        merchantSettlementWallet: invoices.merchantSettlementWallet,
        status: invoices.status,
        expiresAt: invoices.expiresAt,
      })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
      .limit(1);
    if (!invoiceRow) throw new NotFoundError('invoice not found');
    if (!invoiceRow.merchantSettlementWallet) {
      throw new ConflictError(
        'invoice is missing its settlement wallet snapshot; re-create the invoice',
        'INVOICE_MISSING_SETTLEMENT_WALLET',
      );
    }

    // AUD-006: invoice must be payable and not expired.
    if (invoiceRow.status !== 'open' && invoiceRow.status !== 'partially_paid') {
      throw new ConflictError(
        `invoice status ${invoiceRow.status} does not allow preparation`,
        'INVOICE_NOT_PAYABLE',
      );
    }
    if (invoiceRow.expiresAt.getTime() <= Date.now()) {
      throw new ConflictError('invoice has expired', 'INVOICE_EXPIRED');
    }

    // AUD-006: attempt must not be expired.
    if (attempt.expiresAt.getTime() <= Date.now()) {
      throw new ConflictError('payment attempt has expired', 'ATTEMPT_EXPIRED');
    }

    // AUD-010: use the wallet snapshot from the invoice, NOT the current
    // isPrimary. Rotating the primary mid-flight must not invalidate
    // in-flight payments that were promised to the original wallet.

    const [tokenRow] = await db
      .select({
        decimals: paymentTokens.decimals,
        mintAddress: paymentTokens.mintAddress,
      })
      .from(paymentTokens)
      .where(eq(paymentTokens.id, attempt.paymentTokenId))
      .limit(1);
    if (!tokenRow) throw new NotFoundError('payment token not found');

    const quote = await getQuote(attempt.quoteId);

    // AUD-006: quote must not be expired. Consumed quotes are the norm at
    // this point (they were consumed at attempt creation); expiry still
    // matters because the pricing snapshot is stale past expiresAt.
    if (quote.expiresAt.getTime() <= Date.now()) {
      throw new ConflictError('quote has expired', 'QUOTE_EXPIRED');
    }

    if (quote.provider) {
      // ===== Swap Path =====
      if (!app.swapProvider) {
        throw new Error('swap provider not configured but quote requires swap');
      }

      // AUD-005: use the stored provider response (no reconstruction). If
      // providerQuoteJson is null (pre-fix legacy row), fail loudly rather
      // than fabricating values.
      if (quote.providerQuoteJson === null || quote.providerQuoteJson === undefined) {
        throw new ConflictError(
          'quote is missing the stored provider response; re-quote required',
          'QUOTE_MISSING_PROVIDER_RESPONSE',
        );
      }

      const swapQuote: SwapQuote = {
        inputMint: tokenRow.mintAddress,
        outputMint: invoiceRow.settlementMint,
        inAmount: BigInt(quote.inputAmountRaw),
        outAmount: BigInt(quote.expectedOutputRaw),
        otherAmountThreshold: BigInt(quote.minimumOutputRaw),
        slippageBps: 50,
        priceImpactPct: '0',
        routePlan: [],
        rawProviderResponse: quote.providerQuoteJson,
      };

      const merchantAta = await deriveAta({
        mint: invoiceRow.settlementMint,
        owner: invoiceRow.merchantSettlementWallet,
      });

      // AUD-005: check if the merchant's USDC ATA exists. If unknown (Noop
      // RPC or fetch failure), err on the side of including the create -
      // it's idempotent, so on-chain it's a no-op when the ATA already
      // exists.
      const ataExists = await app.rpc.getAccountExists(merchantAta);
      const includeAtaCreate = ataExists !== true;

      const swapInstructions = await app.swapProvider.getSwapInstructions({
        quote: swapQuote,
        taker: attempt.customerWallet,
        destinationTokenAccount: merchantAta,
      });

      // AUD-011: fetch reference for this attempt. New attempts always
      // have one; legacy attempts return null and the builder skips the
      // Memo instruction (backward compatible).
      const referenceAddress = await getAttemptReference(attemptId);

      const plan = await buildSwapTransactionPlan({
        customerWallet: attempt.customerWallet,
        inputMint: tokenRow.mintAddress,
        outputMint: invoiceRow.settlementMint,
        inputAmountRaw: BigInt(attempt.inputAmountRaw),
        minimumOutputRaw: BigInt(attempt.minimumOutputRaw),
        swapInstructions,
        rpc: app.rpc,
        merchantWallet: invoiceRow.merchantSettlementWallet,
        includeAtaCreate,
        ...(referenceAddress ? { referenceAddress } : {}),
      });

      await markPrepared({
        attemptId,
        messageHash: plan.messageHash,
      });

      reply.status(200).send({
        messageBase64: plan.messageBase64,
        summary: plan.summary,
        expiresAt: attempt.expiresAt.toISOString(),
      });
      return;
    }

    // ===== Direct USDC Path =====
    const body = parseOrThrow(prepareBody, request.body ?? {});
    const referenceAddress = await getAttemptReference(attemptId);

    // Frontend audit fix (2026-12-11): auto-detect merchant ATA existence.
    //
    // Previously the client was responsible for passing
    // `includeAtaCreate: true` when the merchant had no USDC ATA. The
    // frontend delivery did not pass it — meaning every first-time
    // merchant's direct USDC payment failed on-chain with
    // `InvalidAccountData` (token account not found).
    //
    // The swap path already auto-detects via `getAccountExists`. This
    // path now matches. Client may still force-include by passing
    // `includeAtaCreate: true` (idempotent — a no-op when the ATA exists).
    // Client cannot force-EXCLUDE when the merchant has no ATA — that
    // would produce a broken transaction.
    const merchantAta = await deriveAta({
      mint: invoiceRow.settlementMint,
      owner: invoiceRow.merchantSettlementWallet,
    });
    const merchantAtaExists = await app.rpc.getAccountExists(merchantAta);
    const includeAtaCreate =
      body.includeAtaCreate === true || merchantAtaExists !== true;

    const plan = await buildDirectUsdcTransferPlan({
      customerWallet: attempt.customerWallet,
      merchantWallet: invoiceRow.merchantSettlementWallet,
      usdcMint: invoiceRow.settlementMint,
      amountRaw: BigInt(attempt.minimumOutputRaw),
      decimals: tokenRow.decimals,
      network: invoiceRow.settlementNetwork as 'mainnet-beta' | 'devnet',
      rpc: app.rpc,
      includeAtaCreate,
      ...(referenceAddress ? { referenceAddress } : {}),
    });

    await markPrepared({
      attemptId,
      messageHash: plan.messageHash,
    });

    reply.status(200).send({
      messageBase64: plan.messageBase64,
      summary: plan.summary,
      expiresAt: attempt.expiresAt.toISOString(),
    });
  });

  // POST /pay/:token/attempt/:attemptId/submit
  app.post(
    '/pay/:token/attempt/:attemptId/submit',
    {
      // AUD-013: submission triggers an RPC broadcast — must be tightly
      // throttled to prevent RPC exhaustion.
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
    const { token, attemptId } = request.params as {
      token: string;
      attemptId: string;
    };
    if (!uuidSchema.safeParse(attemptId).success) {
      throw new NotFoundError('payment attempt not found');
    }
    await requireAttemptAccess(request, attemptId);

    const invoiceId = await resolveInvoiceIdFromToken(token);
    if (!invoiceId) throw new NotFoundError('payment link not found');

    const attempt = await getPaymentAttempt(attemptId);
    if (attempt.invoiceId !== invoiceId) {
      throw new NotFoundError('payment attempt not found');
    }

    const [invoiceRow] = await db
      .select({
        settlementNetwork: invoices.settlementNetwork,
        status: invoices.status,
        expiresAt: invoices.expiresAt,
      })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
      .limit(1);
    if (!invoiceRow) throw new NotFoundError('invoice not found');

    // AUD-006: enforce lifecycle invariants at submit time. A previously
    // valid prepared transaction can become invalid if the invoice was
    // cancelled or its attempt expired between /prepare and /submit.
    if (invoiceRow.status !== 'open' && invoiceRow.status !== 'partially_paid') {
      throw new ConflictError(
        `invoice status ${invoiceRow.status} does not allow submission`,
        'INVOICE_NOT_PAYABLE',
      );
    }
    if (invoiceRow.expiresAt.getTime() <= Date.now()) {
      throw new ConflictError('invoice has expired', 'INVOICE_EXPIRED');
    }
    if (attempt.expiresAt.getTime() <= Date.now()) {
      throw new ConflictError('payment attempt has expired', 'ATTEMPT_EXPIRED');
    }
    const quoteCheck = await getQuote(attempt.quoteId);
    if (quoteCheck.expiresAt.getTime() <= Date.now()) {
      throw new ConflictError('quote has expired', 'QUOTE_EXPIRED');
    }

    const body = parseOrThrow(submitBody, request.body);
    const result = await submitSignedTransaction({
      attempt,
      network: invoiceRow.settlementNetwork,
      signedTransactionBase64: body.signedTransactionBase64,
      rpc: app.rpc,
      enableLiveSubmission: app.enableLiveSubmission,
    });

    reply.status(202).send(result);
    },
  );
}
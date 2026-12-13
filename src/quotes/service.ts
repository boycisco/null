import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  invoices,
  paymentAttempts,
  paymentTokens,
  quotes,
} from '../db/schema.js';
import {
  ConflictError,
  NotFoundError,
  UnsupportedAssetError,
  ValidationError,
} from '../errors.js';
// AUD-014: CoinGecko is no longer called from the quote path. Direct USDC
// quotes use the outstanding USDC amount; swap quotes use Jupiter's
// ExactOut quote. See `createQuote` below.
import type { PriceProvider } from '../pricing/types.js';
import { requireEnabledTokenByMint } from '../reference/service.js';
import type { SwapProvider } from '../swaps/types.js';
import { getOutstandingBalance } from './outstanding.js';
import { ACTIVE_ATTEMPT_STATUSES } from '../payments/attempts.js';
import { buildExactOutSwapQuote } from './swap-math.js';

export const QUOTE_EXPIRY_SECONDS = 60;

export const USDC_MINTS: Record<string, string> = {
  'mainnet-beta': 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  devnet: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
};

export const QUOTE_STATUS = {
  ACTIVE: 'active',
  EXPIRED: 'expired',
  CONSUMED: 'consumed',
  INVALIDATED: 'invalidated',
} as const;

export type QuoteStatus = (typeof QUOTE_STATUS)[keyof typeof QUOTE_STATUS];

export interface QuoteRecord {
  id: string;
  invoiceId: string;
  paymentTokenId: string;
  // AUD-014: nullable. Direct USDC and swap quotes have no CoinGecko
  // snapshot — their pricing authority is the outstanding USDC amount or
  // the Jupiter quote respectively.
  pricingSnapshotId: string | null;
  inputAmountRaw: string;
  expectedOutputRaw: string;
  minimumOutputRaw: string;
  provider: string | null;
  providerQuoteId: string | null;
  providerQuoteJson: unknown;
  status: QuoteStatus;
  expiresAt: Date;
  createdAt: Date;
}

export function quoteToJson(q: QuoteRecord): Record<string, unknown> {
  return {
    id: q.id,
    invoiceId: q.invoiceId,
    paymentTokenId: q.paymentTokenId,
    inputAmountRaw: q.inputAmountRaw,
    expectedOutputRaw: q.expectedOutputRaw,
    minimumOutputRaw: q.minimumOutputRaw,
    provider: q.provider,
    status: q.status,
    expiresAt: q.expiresAt.toISOString(),
    createdAt: q.createdAt.toISOString(),
  };
}

function toQuoteRecord(row: typeof quotes.$inferSelect): QuoteRecord {
  return {
    id: row.id,
    invoiceId: row.invoiceId,
    paymentTokenId: row.paymentTokenId,
    pricingSnapshotId: row.pricingSnapshotId,
    inputAmountRaw: row.inputAmountRaw,
    expectedOutputRaw: row.expectedOutputRaw,
    minimumOutputRaw: row.minimumOutputRaw,
    provider: row.provider,
    providerQuoteId: row.providerQuoteId,
    providerQuoteJson: row.providerQuoteJson,
    status: row.status as QuoteStatus,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

export async function createQuote(args: {
  invoiceId: string;
  paymentTokenId: string;
  provider: PriceProvider;
  swapProvider?: SwapProvider;
}): Promise<QuoteRecord> {
  const [invoice] = await db
    .select()
    .from(invoices)
    .where(eq(invoices.id, args.invoiceId))
    .limit(1);
  if (!invoice) throw new NotFoundError('invoice not found');

  const now = new Date();
  if (invoice.status !== 'open' && invoice.status !== 'partially_paid') {
    throw new ValidationError(
      `invoice status ${invoice.status} does not allow new quotes`,
      'INVOICE_NOT_OPEN',
    );
  }
  if (invoice.expiresAt.getTime() <= now.getTime()) {
    throw new ValidationError('invoice has expired', 'INVOICE_EXPIRED');
  }

  const [token] = await db
    .select()
    .from(paymentTokens)
    .where(eq(paymentTokens.id, args.paymentTokenId))
    .limit(1);
  if (!token) throw new NotFoundError('payment token not found');
  if (token.network !== invoice.settlementNetwork) {
    throw new ValidationError('payment token network mismatch', 'TOKEN_NETWORK_MISMATCH');
  }
  await requireEnabledTokenByMint({
    network: token.network,
    mintAddress: token.mintAddress,
  });

  const usdcMint = USDC_MINTS[invoice.settlementNetwork];
  if (!usdcMint) {
    throw new ValidationError(`no USDC mint for network ${invoice.settlementNetwork}`, 'NO_USDC_MINT');
  }

  const outstanding = await getOutstandingBalance({
    invoiceId: invoice.id,
    settlementTargetRaw: invoice.settlementTargetRaw,
  });
  if (outstanding === 0n) {
    throw new ConflictError('invoice is fully paid', 'INVOICE_PAID');
  }

  const [activeAttempt] = await db
    .select({ id: paymentAttempts.id })
    .from(paymentAttempts)
    .where(
      and(
        eq(paymentAttempts.invoiceId, invoice.id),
        inArray(paymentAttempts.status, [...ACTIVE_ATTEMPT_STATUSES]),
      ),
    )
    .limit(1);
  if (activeAttempt) {
    throw new ConflictError('another payment attempt is active', 'ACTIVE_ATTEMPT_EXISTS');
  }

  let inputAmountRaw: string;
  let expectedOutputRaw: string;
  let minimumOutputRaw: string;

  if (token.mintAddress === usdcMint) {
    // AUD-014: Direct USDC needs no pricing provider. The outstanding USDC
    // amount IS the quote — no fiat conversion occurs in this path.
    // `pricingSnapshotId: null` records that no market-price decision was
    // made; the amounts themselves are the audit trail. This path works
    // with CoinGecko fully offline.
    inputAmountRaw = outstanding.toString();
    expectedOutputRaw = outstanding.toString();
    minimumOutputRaw = outstanding.toString();

    const [row] = await db
      .insert(quotes)
      .values({
        invoiceId: invoice.id,
        paymentTokenId: token.id,
        pricingSnapshotId: null,
        inputAmountRaw,
        expectedOutputRaw,
        minimumOutputRaw,
        provider: null,
        providerQuoteId: null,
        providerQuoteJson: null,
        status: QUOTE_STATUS.ACTIVE,
        expiresAt: new Date(now.getTime() + QUOTE_EXPIRY_SECONDS * 1000),
      })
      .returning();

    if (!row) throw new Error('failed to insert quote');
    return toQuoteRecord(row);
  }

  // Non-USDC path (Swap)
  if (!args.swapProvider) {
    throw new UnsupportedAssetError('swap provider not configured', 'NO_SWAP_PROVIDER');
  }

  // AUD-002: single ExactOut call. ExactOut guarantees the exact output
  // requested; minimumOutputRaw is outAmount, not a slippage-reduced floor.
  const SLIPPAGE_BPS = 50; // 0.5% per ADR-014

  const exactOut = await args.swapProvider.getQuote({
    inputMint: token.mintAddress,
    outputMint: usdcMint,
    amount: outstanding,
    swapMode: 'ExactOut',
    slippageBps: SLIPPAGE_BPS,
  });

  const swapQuote = buildExactOutSwapQuote({ outstanding, exactOut });

  inputAmountRaw = swapQuote.inputAmountRaw.toString();
  expectedOutputRaw = swapQuote.expectedOutputRaw.toString();
  minimumOutputRaw = swapQuote.minimumOutputRaw.toString();

  // AUD-014: Jupiter is the pricing authority for a swap quote. Its
  // ExactOut response fully determines the input amount required to
  // deliver `outstanding` USDC. No CoinGecko call is made here — the
  // provider becomes irrelevant to swap checkout. The full Jupiter
  // response is preserved in `providerQuoteJson` for audit.
  //
  // `pricingSnapshotId: null` is explicit: the audit trail for this quote
  // is the Jupiter raw response, not a CoinGecko USDC/USD rate.
  const swapProvider = args.swapProvider;
  const [row] = await db
    .insert(quotes)
    .values({
      invoiceId: invoice.id,
      paymentTokenId: token.id,
      pricingSnapshotId: null,
      inputAmountRaw,
      expectedOutputRaw,
      minimumOutputRaw,
      provider: swapProvider.name,
      providerQuoteId: JSON.stringify(exactOut.routePlan),
      // AUD-005: persist the full provider response verbatim.
      providerQuoteJson: exactOut.rawProviderResponse ?? null,
      status: QUOTE_STATUS.ACTIVE,
      expiresAt: new Date(now.getTime() + QUOTE_EXPIRY_SECONDS * 1000),
    })
    .returning();

  if (!row) throw new Error('failed to insert quote');
  return toQuoteRecord(row);
}

export async function getQuote(quoteId: string): Promise<QuoteRecord> {
  const [row] = await db.select().from(quotes).where(eq(quotes.id, quoteId)).limit(1);
  if (!row) throw new NotFoundError('quote not found');
  return toQuoteRecord(row);
}
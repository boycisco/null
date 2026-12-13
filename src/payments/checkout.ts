import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { invoices, merchants, paymentLinks } from '../db/schema.js';
import { formatUnits } from '../money.js';
import { getCurrency, listEnabledTokens } from '../reference/service.js';
import { hashPaymentLinkToken } from './links.js';
import { getOutstandingBalance } from '../quotes/outstanding.js';
import { ACTIVE_ATTEMPT_STATUSES } from './attempts.js';
import { paymentAttempts } from '../db/schema.js';

const USDC_DECIMALS = 6;

export type CheckoutStatus =
  | 'open'
  | 'partially_paid'
  | 'paid'
  | 'expired'
  | 'cancelled';

export interface CheckoutToken {
  id: string;
  symbol: string;
  name: string;
  decimals: number;
  mintAddress: string;
  isStablecoin: boolean;
  /**
   * Integration fix (2026-12-11): the frontend filters `availableTokens`
   * by `isEnabled`. This field was missing from the mapping, causing every
   * token to be filtered out and the checkout page to render "No payment
   * tokens are currently enabled." The API contract in docs/frontend/API.md
   * documents `availableTokens` as full token objects; this restores the
   * missing field. All tokens returned here are enabled by construction
   * (`listEnabledTokens` queries `is_enabled = true`), but including the
   * field keeps the shape consistent with `GET /tokens`.
   */
  isEnabled: boolean;
}

export interface CheckoutPayload {
  invoicePublicId: string;
  merchantName: string;
  amountMinor: string;
  amountDisplay: string;
  currencyCode: string;
  currencySymbol: string;
  settlementAsset: string;
  settlementTargetRaw: string;
  settlementTargetDisplay: string;
  outstandingTargetRaw: string;
  // AUD-026: no internal attempt UUID on the public checkout payload.
  activeAttempt: { expiresAt: string } | null;
  network: string;
  description: string | null;
  expiresAt: string;
  status: CheckoutStatus;
  isExpired: boolean;
  availableTokens: CheckoutToken[];
}

export type CheckoutResult =
  | { kind: 'ok'; payload: CheckoutPayload }
  | { kind: 'expired'; payload: CheckoutPayload }
  | { kind: 'not_found' };

/**
 * Format a fiat amount preserving its declared precision.
 *   10000n with 2 decimals -> "100.00"
 *   10000n with 0 decimals -> "10000"
 */
function formatFiat(amountMinor: bigint, decimals: number): string {
  const negative = amountMinor < 0n;
  const abs = negative ? -amountMinor : amountMinor;
  const scale = 10n ** BigInt(decimals);
  const intPart = abs / scale;
  const fracPart = abs % scale;
  const frac =
    decimals > 0 ? '.' + fracPart.toString().padStart(decimals, '0') : '';
  return (negative ? '-' : '') + intPart.toString() + frac;
}

/**
 * Resolve a payment-link token into a customer-facing checkout payload.
 *
 * Per ADR-028, the payment-link token is an opaque capability. Exposing
 * only the link's id as `invoicePublicId` prevents probing internal invoice
 * records while giving the client a stable handle for the session.
 *
 * Expiration is computed from `expiresAt`; DATABASE.md / ADR-011 require
 * that funds already submitted for an expired invoice still be reconciled,
 * so we do not flip DB status here — we only reflect the derived state.
 */
export async function resolveCheckout(
  token: string,
): Promise<CheckoutResult> {
  const tokenHash = hashPaymentLinkToken(token);

  const [row] = await db
    .select({
      link: paymentLinks,
      invoice: invoices,
      merchant: merchants,
    })
    .from(paymentLinks)
    .innerJoin(invoices, eq(paymentLinks.invoiceId, invoices.id))
    .innerJoin(merchants, eq(invoices.merchantId, merchants.id))
    .where(
      and(
        eq(paymentLinks.tokenHash, tokenHash),
        isNull(paymentLinks.revokedAt),
      ),
    )
    .limit(1);

  if (!row) return { kind: 'not_found' };

  const { link, invoice, merchant } = row;
  const currency = await getCurrency(invoice.currencyCode);
  const tokens = await listEnabledTokens({
    network: invoice.settlementNetwork,
  });

  const now = new Date();
  const isExpiredByTime = invoice.expiresAt.getTime() <= now.getTime();
  const dbStatus = invoice.status;

  let status: CheckoutStatus;
  if (dbStatus === 'paid') status = 'paid';
  else if (dbStatus === 'cancelled') status = 'cancelled';
  else if (dbStatus === 'partially_paid') {
    // AUD-024: expired partially_paid invoices surface as 'expired', not
    // 'partially_paid'. Pre-fix the customer saw isExpired: false until
    // their next POST /quote returned INVOICE_EXPIRED.
    status = isExpiredByTime ? 'expired' : 'partially_paid';
  } else if (dbStatus === 'open') {
    status = isExpiredByTime ? 'expired' : 'open';
  } else {
    // Defensive: unknown DB status — treat as expired/unavailable.
    status = 'expired';
  }

  const isExpired = status === 'expired';
  const targetBig = BigInt(invoice.settlementTargetRaw);

  const outstandingTarget = await getOutstandingBalance({
    invoiceId: invoice.id,
    settlementTargetRaw: invoice.settlementTargetRaw,
  });

  const [activeAttemptRow] = await db
    .select({
      id: paymentAttempts.id,
      expiresAt: paymentAttempts.expiresAt,
    })
    .from(paymentAttempts)
    .where(
      and(
        eq(paymentAttempts.invoiceId, invoice.id),
        inArray(paymentAttempts.status, [...ACTIVE_ATTEMPT_STATUSES]),
      ),
    )
    .limit(1);

  const payload: CheckoutPayload = {
    invoicePublicId: link.id,
    merchantName: merchant.name,
    amountMinor: invoice.amountMinor.toString(),
    amountDisplay: formatFiat(invoice.amountMinor, currency.decimals),
    currencyCode: invoice.currencyCode,
    currencySymbol: currency.symbol,
    settlementAsset: invoice.settlementAsset,
    settlementTargetRaw: invoice.settlementTargetRaw,
    settlementTargetDisplay: formatUnits(targetBig, USDC_DECIMALS),
    outstandingTargetRaw: outstandingTarget.toString(),
    // AUD-026: do not leak the internal attempt UUID on the public
    // checkout payload. Clients get hasActiveAttempt + expiry, which is
    // all the UI needs. Mutations still require the opaque attempt token
    // returned by POST .../attempt.
    activeAttempt: activeAttemptRow
      ? {
          expiresAt: activeAttemptRow.expiresAt.toISOString(),
        }
      : null,
    network: invoice.settlementNetwork,
    description: invoice.description,
    expiresAt: invoice.expiresAt.toISOString(),
    status,
    isExpired,
    availableTokens: tokens.map((t) => ({
      id: t.id,
      symbol: t.symbol,
      name: t.name,
      decimals: t.decimals,
      mintAddress: t.mintAddress,
      isStablecoin: t.isStablecoin,
      isEnabled: t.isEnabled,
    })),
  };

  if (status === 'expired' || status === 'cancelled') {
    return { kind: 'expired', payload };
  }
  return { kind: 'ok', payload };
}
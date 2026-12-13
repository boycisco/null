import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  idempotencyKeys,
  invoices,
  merchantWallets,
  merchants,
  paymentAttempts,
  paymentLinks,
} from '../db/schema.js';
import { ConflictError, NotFoundError, ValidationError } from '../errors.js';
import { usdcMintForNetwork } from '../merchants/settlement.js';
import { emitInTx } from '../outbox/emitter.js';
import { generatePaymentLinkToken } from '../payments/links.js';
import { getUsdcTargetForInvoice } from '../pricing/service.js';
import type { PriceProvider } from '../pricing/types.js';
import { requireEnabledCurrency } from '../reference/service.js';
import {
  computeExpiresAt,
  DEFAULT_EXPIRY_SECONDS,
  resolveExpirySeconds,
} from './expiry.js';

export const INVOICE_STATUS = {
  DRAFT: 'draft',
  OPEN: 'open',
  PARTIALLY_PAID: 'partially_paid',
  PAID: 'paid',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
} as const;

export type InvoiceStatus = (typeof INVOICE_STATUS)[keyof typeof INVOICE_STATUS];

export interface InvoiceRecord {
  id: string;
  merchantId: string;
  amountMinor: bigint;
  currencyCode: string;
  settlementAsset: string;
  settlementMint: string;
  settlementNetwork: string;
  settlementTargetRaw: string;
  status: InvoiceStatus;
  description: string | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface InvoiceJson {
  id: string;
  merchantId: string;
  amountMinor: string;
  currencyCode: string;
  settlementAsset: string;
  settlementMint: string;
  settlementNetwork: string;
  settlementTargetRaw: string;
  status: string;
  description: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export function invoiceToJson(inv: InvoiceRecord): InvoiceJson {
  return {
    id: inv.id,
    merchantId: inv.merchantId,
    amountMinor: inv.amountMinor.toString(),
    currencyCode: inv.currencyCode,
    settlementAsset: inv.settlementAsset,
    settlementMint: inv.settlementMint,
    settlementNetwork: inv.settlementNetwork,
    settlementTargetRaw: inv.settlementTargetRaw,
    status: inv.status,
    description: inv.description,
    expiresAt: inv.expiresAt.toISOString(),
    createdAt: inv.createdAt.toISOString(),
    updatedAt: inv.updatedAt.toISOString(),
  };
}

export interface CreatedInvoice {
  invoice: InvoiceRecord;
  paymentLinkToken: string;
  responseBody: InvoiceJson & {
    paymentLinkToken: string;
    checkoutUrl: string;
  };
}

function toInvoiceRecord(row: typeof invoices.$inferSelect): InvoiceRecord {
  const dbStatus = row.status as InvoiceStatus;
  // 2026-12-12 integration fix: derive 'expired' at read-time when the
  // invoice is past its expiresAt but the DB row still says 'open' or
  // 'partially_paid'. The expiry worker transitions DB rows on a 60s
  // poll interval; during that window, list/get responses must reflect
  // reality, not stale DB state. Also covers deployments where the
  // worker isn't running at all — the merchant dashboard still shows
  // correct state.
  const isTimeExpired = row.expiresAt.getTime() <= Date.now();
  const derivedStatus: InvoiceStatus =
    isTimeExpired &&
    (dbStatus === INVOICE_STATUS.OPEN || dbStatus === INVOICE_STATUS.PARTIALLY_PAID)
      ? INVOICE_STATUS.EXPIRED
      : dbStatus;

  return {
    id: row.id,
    merchantId: row.merchantId,
    amountMinor: row.amountMinor,
    currencyCode: row.currencyCode,
    settlementAsset: row.settlementAsset,
    settlementMint: row.settlementMint,
    settlementNetwork: row.settlementNetwork,
    settlementTargetRaw: row.settlementTargetRaw,
    status: derivedStatus,
    description: row.description,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function createInvoice(args: {
  userId: string;
  merchantId: string;
  amountMinor: bigint;
  currencyCode?: string;
  description?: string;
  expirySeconds?: number;
  provider: PriceProvider;
  checkoutBaseUrl?: string;
  idempotencyRowId?: string;
}): Promise<CreatedInvoice> {
  const [merchant] = await db
    .select()
    .from(merchants)
    .where(
      and(
        eq(merchants.id, args.merchantId),
        eq(merchants.userId, args.userId),
      ),
    )
    .limit(1);
  if (!merchant) throw new NotFoundError('merchant not found');

  if (merchant.status !== 'active') {
    throw new ValidationError(
      'merchant is not active; complete onboarding before creating invoices',
      'MERCHANT_INACTIVE',
    );
  }
  const [wallet] = await db
    .select()
    .from(merchantWallets)
    .where(
      and(
        eq(merchantWallets.merchantId, args.merchantId),
        eq(merchantWallets.isPrimary, true),
      ),
    )
    .limit(1);
  if (!wallet) {
    throw new ValidationError(
      'merchant has no primary settlement wallet',
      'NO_PRIMARY_WALLET',
    );
  }
  if (!wallet.verifiedAt) {
    throw new ValidationError(
      'primary settlement wallet is not verified',
      'WALLET_UNVERIFIED',
    );
  }

  const currencyCode = args.currencyCode ?? merchant.defaultCurrency;
  if (!currencyCode) {
    throw new ValidationError(
      'currencyCode is required (merchant has no default currency)',
      'CURRENCY_REQUIRED',
    );
  }
  const currency = await requireEnabledCurrency(currencyCode);

  if (args.amountMinor <= 0n) {
    throw new ValidationError(
      `amountMinor must be positive, got ${args.amountMinor}`,
    );
  }
  const expirySeconds = resolveExpirySeconds(args.expirySeconds);
  const now = new Date();
  const expiresAt = computeExpiresAt(now, expirySeconds);

  const settlementMint = usdcMintForNetwork(wallet.network);
  const link = generatePaymentLinkToken();
  const baseUrl = (args.checkoutBaseUrl ?? 'http://localhost:4000').replace(
    /\/+$/,
    '',
  );

  const { invoiceRow, responseBody } = await db.transaction(async (tx) => {
    // AUD-024: compute rate + persist snapshot INSIDE the invoice
    // transaction so a failed invoice insert rolls back the snapshot.
    // The external provider call has no INSERT before it, so no row
    // locks are held during the network round-trip.
    const { targetRaw } = await getUsdcTargetForInvoice({
      amountMinor: args.amountMinor,
      currency,
      provider: args.provider,
      tx,
    });

    const [invRow] = await tx
      .insert(invoices)
      .values({
        merchantId: args.merchantId,
        amountMinor: args.amountMinor,
        currencyCode: currency.code,
        settlementAsset: 'USDC',
        settlementMint,
        settlementNetwork: wallet.network,
        merchantSettlementWallet: wallet.address,
        settlementTargetRaw: targetRaw.toString(),
        status: INVOICE_STATUS.OPEN,
        description: args.description ?? null,
        expiresAt,
      })
      .returning();
    if (!invRow) throw new Error('failed to insert invoice');

    await tx.insert(paymentLinks).values({
      invoiceId: invRow.id,
      tokenHash: link.tokenHash,
      status: 'active',
    });

    // Phase 11b: emit InvoiceCreated atomically with the invoice insert
    await emitInTx(tx, {
      eventType: 'InvoiceCreated',
      aggregateType: 'invoice',
      aggregateId: invRow.id,
      payload: {
        invoiceId: invRow.id,
        merchantId: invRow.merchantId,
        amountMinor: invRow.amountMinor.toString(),
        currencyCode: invRow.currencyCode,
        settlementTargetRaw: invRow.settlementTargetRaw,
        settlementNetwork: invRow.settlementNetwork,
        expiresAt: invRow.expiresAt.toISOString(),
      },
    });

    const body = {
      ...invoiceToJson(toInvoiceRecord(invRow)),
      paymentLinkToken: link.token,
      checkoutUrl: `${baseUrl}/pay/${link.token}`,
    };

    if (args.idempotencyRowId) {
      const updated = await tx
        .update(idempotencyKeys)
        .set({
          responseStatus: 201,
          responseBody: body,
          resourceType: 'invoice',
          resourceId: invRow.id,
        })
        .where(eq(idempotencyKeys.id, args.idempotencyRowId))
        .returning({ id: idempotencyKeys.id });
      if (updated.length === 0) {
        throw new Error('idempotency claim row disappeared during commit');
      }
    }

    return { invoiceRow: invRow, responseBody: body };
  });

  return {
    invoice: toInvoiceRecord(invoiceRow),
    paymentLinkToken: link.token,
    responseBody,
  };
}

export async function getInvoice(args: {
  userId: string;
  invoiceId: string;
}): Promise<InvoiceRecord> {
  const [row] = await db
    .select({ invoice: invoices })
    .from(invoices)
    .innerJoin(merchants, eq(invoices.merchantId, merchants.id))
    .where(
      and(eq(invoices.id, args.invoiceId), eq(merchants.userId, args.userId)),
    )
    .limit(1);
  if (!row) throw new NotFoundError('invoice not found');
  return toInvoiceRecord(row.invoice);
}

export async function listInvoices(args: {
  userId: string;
  merchantId?: string;
  /** AUD-023: filter by invoice status. Enables the merchant dashboard to
   *  query e.g. only open invoices without client-side filtering. */
  status?: InvoiceStatus;
  limit?: number;
  offset?: number;
}): Promise<InvoiceRecord[]> {
  const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
  const offset = Math.max(args.offset ?? 0, 0);
  const conditions = [eq(merchants.userId, args.userId)];
  if (args.merchantId) {
    conditions.push(eq(invoices.merchantId, args.merchantId));
  }
  if (args.status) {
    conditions.push(eq(invoices.status, args.status));
  }
  const rows = await db
    .select({ invoice: invoices })
    .from(invoices)
    .innerJoin(merchants, eq(invoices.merchantId, merchants.id))
    .where(and(...conditions))
    .orderBy(desc(invoices.createdAt))
    .limit(limit)
    .offset(offset);
  return rows.map((r) => toInvoiceRecord(r.invoice));
}

/**
 * Cancel an invoice. AUD-006: revokes the payment link and cancels any
 * unsubmitted attempts atomically.
 *
 * Attempts in `submitted`, `confirming`, or `pending_reconciliation`
 * represent on-chain transactions that may still settle — those are
 * NOT touched here (they'll resolve via reconciliation).
 */
export async function cancelInvoice(args: {
  userId: string;
  invoiceId: string;
}): Promise<InvoiceRecord> {
  const existing = await getInvoice(args);
  if (existing.status === INVOICE_STATUS.PAID) {
    throw new ConflictError('cannot cancel a paid invoice');
  }
  if (existing.status === INVOICE_STATUS.CANCELLED) {
    return existing;
  }

  return await db.transaction(async (tx) => {
    // Revoke the payment link so the checkout URL no longer resolves.
    await tx
      .update(paymentLinks)
      .set({ revokedAt: new Date(), status: 'revoked' })
      .where(eq(paymentLinks.invoiceId, args.invoiceId));

    // Expire unsubmitted attempts so nothing can be signed + broadcast
    // against a cancelled invoice.
    await tx
      .update(paymentAttempts)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(
        and(
          eq(paymentAttempts.invoiceId, args.invoiceId),
          inArray(paymentAttempts.status, [
            'preparing',
            'awaiting_signature',
          ]),
        ),
      );

    const [updated] = await tx
      .update(invoices)
      .set({ status: INVOICE_STATUS.CANCELLED, updatedAt: new Date() })
      .where(eq(invoices.id, args.invoiceId))
      .returning();
    if (!updated) throw new Error('failed to update invoice');
    return toInvoiceRecord(updated);
  });
}

export { DEFAULT_EXPIRY_SECONDS };
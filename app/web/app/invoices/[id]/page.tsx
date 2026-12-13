'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, Ban, RefreshCw, Info } from 'lucide-react';
import { MerchantShell } from '@/components/layout/MerchantShell';
import {
  AddressDisplay,
  ConfirmModal,
  CopyButton,
  InlineAlert,
  Skeleton,
  StatusBadge,
} from '@/components/ui/Primitives';
import { useAuth } from '@/lib/auth/AuthContext';
import { cancelInvoice, getInvoice, listCurrencies } from '@/lib/api/endpoints';
import { ApiError, getFriendlyErrorMessage } from '@/lib/api/client';
import type { Currency, Invoice } from '@/lib/api/types';
import {
  formatAbsoluteTime,
  formatFiatMinor,
  formatRelativeTime,
  formatUsdcRaw,
} from '@/lib/utils/amounts';
import { getRememberedCheckoutUrl } from '@/lib/utils/checkoutLinkCache';
import { cn } from '@/lib/utils';

export default function InvoiceDetailPage() {
  const params = useParams<{ id: string }>();
  const invoiceId = params?.id;
  const { sessionToken } = useAuth();

  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [currency, setCurrency] = useState<Currency | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const checkoutUrl = invoiceId ? getRememberedCheckoutUrl(invoiceId) : null;

  const loadDetail = useCallback(async () => {
    if (!sessionToken || !invoiceId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [inv, currencies] = await Promise.all([
        getInvoice(sessionToken, invoiceId),
        listCurrencies().catch(() => [] as Currency[]),
      ]);
      setInvoice(inv);
      setCurrency(currencies.find((c) => c.code === inv.currencyCode) ?? null);
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'SESSION_EXPIRED' || err.code === 'ACCOUNT_INACTIVE')) {
        return;
      }
      setError(getFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [invoiceId, sessionToken]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const handleConfirmCancel = async () => {
    if (!sessionToken || !invoice) return;
    setCancelling(true);
    setCancelError(null);
    try {
      const updated = await cancelInvoice(sessionToken, invoice.id);
      setInvoice(updated);
      setCancelModalOpen(false);
    } catch (err) {
      setCancelError(getFriendlyErrorMessage(err));
      setCancelModalOpen(false);
    } finally {
      setCancelling(false);
    }
  };

  const canCancel =
    invoice !== null &&
    (invoice.status === 'open' || invoice.status === 'partially_paid' || invoice.status === 'draft');

  return (
    <MerchantShell>
      {/* Added pt-20 sm:pt-24 to push everything down below the floating top-right pill */}
      <div className="space-y-6 pt-6 sm:pt-12">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <Link
            href="/invoices"
            className="inline-flex min-h-[40px] items-center gap-2 text-sm font-medium text-[#5C5C66] hover:text-[#121214]"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>Back to invoices</span>
          </Link>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => void loadDetail()}
              disabled={loading}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-xl border border-[#E6E3DE] bg-white px-3.5 py-2 text-xs font-medium text-[#121214] hover:bg-[#F4F2EE] disabled:opacity-50"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} aria-hidden="true" />
              <span>Refresh</span>
            </button>
            {invoice && (
              <button
                type="button"
                disabled={!canCancel || cancelling}
                onClick={() => setCancelModalOpen(true)}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-xl border border-red-200 bg-white px-4 py-2 text-xs font-semibold text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-45 transition-colors"
              >
                <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Cancel invoice</span>
              </button>
            )}
          </div>
        </div>

        {cancelError && <InlineAlert tone="error" message={cancelError} />}

        {loading ? (
          <div className="space-y-4">
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-48 w-full" />
          </div>
        ) : error ? (
          <InlineAlert
            tone="error"
            message={error}
            action={
              <button
                type="button"
                onClick={() => void loadDetail()}
                className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-900 hover:bg-red-50"
              >
                Retry
              </button>
            }
          />
        ) : invoice ? (
          <div className="grid gap-6 lg:grid-cols-12">
            {/* Primary Invoice Summary */}
            <div className="lg:col-span-7 space-y-6">
              <div className="rounded-2xl border border-[#E6E3DE] bg-white p-6 sm:p-8">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <StatusBadge status={invoice.status} />
                  {/* Removed mainnet-beta / invoice.settlementNetwork here */}
                </div>

                <div className="mt-6">
                  <p className="text-xs font-semibold uppercase tracking-wider text-[#5C5C66]">
                    Invoice amount
                  </p>
                  <p className="mt-1 font-mono text-4xl font-semibold tabular-nums tracking-tight text-[#121214]">
                    {formatFiatMinor(
                      invoice.amountMinor,
                      currency?.symbol ?? `${invoice.currencyCode} `,
                      currency?.decimals ?? 2,
                    )}
                  </p>
                  <p className="mt-1.5 font-mono text-sm tabular-nums text-[#5C5C66]">
                    Settlement target: {formatUsdcRaw(invoice.settlementTargetRaw)} {invoice.settlementAsset}
                  </p>
                </div>

                {invoice.description && (
                  <div className="mt-6 border-t border-[#E6E3DE] pt-5">
                    <p className="text-xs font-semibold uppercase tracking-wider text-[#5C5C66]">
                      Description
                    </p>
                    <p className="mt-1 text-sm text-[#121214]">{invoice.description}</p>
                  </div>
                )}
              </div>

              {/* Payment Link Section */}
              <div className="rounded-2xl border border-[#E6E3DE] bg-white p-6">
                <h2 className="font-serif text-lg font-semibold text-[#121214]">
                  Payment link
                </h2>
                {invoice.status === 'cancelled' ? (
                  <p className="mt-2 text-sm text-red-700">
                    This invoice was cancelled. Its payment link has been revoked and is no longer valid.
                  </p>
                ) : checkoutUrl ? (
                  <div className="mt-3 space-y-3">
                    <p className="truncate rounded-xl bg-[#F4F2EE] px-3.5 py-2.5 font-mono text-xs text-[#121214]">
                      {checkoutUrl}
                    </p>
                    <CopyButton
                      value={checkoutUrl}
                      label="Copy checkout link"
                      copiedLabel="Copied!"
                      size="md"
                    />
                  </div>
                ) : (
                  <div className="mt-2 flex items-start gap-2.5 text-sm text-[#5C5C66]">
                    <Info className="mt-0.5 h-4 w-4 shrink-0 text-[#7C3AED]" aria-hidden="true" />
                    <p>
                      For security, checkout link tokens are returned only at invoice creation and are hashed at rest on the server.
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Metadata Sidebar */}
            <div className="lg:col-span-5">
              <div className="rounded-2xl border border-[#E6E3DE] bg-white p-6">
                <h2 className="font-serif text-lg font-semibold text-[#121214]">
                  Invoice details
                </h2>
                <dl className="mt-4 divide-y divide-[#E6E3DE] text-sm">
                  <div className="flex items-center justify-between py-3 gap-4">
                    <dt className="text-[#5C5C66]">Invoice ID</dt>
                    <dd className="font-mono text-xs text-[#121214]">
                      <AddressDisplay value={invoice.id} />
                    </dd>
                  </div>
                  <div className="flex items-center justify-between py-3 gap-4">
                    <dt className="text-[#5C5C66]">Currency</dt>
                    <dd className="font-medium text-[#121214]">{invoice.currencyCode}</dd>
                  </div>
                  <div className="flex items-center justify-between py-3 gap-4">
                    <dt className="text-[#5C5C66]">Settlement mint</dt>
                    <dd>
                      <AddressDisplay value={invoice.settlementMint} explorerLink />
                    </dd>
                  </div>
                  <div className="flex items-center justify-between py-3 gap-4">
                    <dt className="text-[#5C5C66]">Created</dt>
                    <dd className="text-right text-xs text-[#121214]">
                      <div>{formatAbsoluteTime(invoice.createdAt)}</div>
                      <div className="text-[#5C5C66]">{formatRelativeTime(invoice.createdAt)}</div>
                    </dd>
                  </div>
                  <div className="flex items-center justify-between py-3 gap-4">
                    <dt className="text-[#5C5C66]">Expires</dt>
                    <dd className="text-right text-xs text-[#121214]">
                      <div>{formatAbsoluteTime(invoice.expiresAt)}</div>
                      <div className="text-[#5C5C66]">{formatRelativeTime(invoice.expiresAt)}</div>
                    </dd>
                  </div>
                </dl>
              </div>
            </div>
          </div>
        ) : null}

        <ConfirmModal
          open={cancelModalOpen}
          title="Cancel this invoice?"
          description="Cancelling revokes the payment link immediately. Unsubmitted customer attempts will expire, and this cannot be undone."
          confirmLabel="Cancel invoice"
          destructive
          isBusy={cancelling}
          onConfirm={() => void handleConfirmCancel()}
          onCancel={() => setCancelModalOpen(false)}
        />
      </div>
    </MerchantShell>
  );
}
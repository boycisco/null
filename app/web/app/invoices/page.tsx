'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  FileText,
  Plus,
  RefreshCw,
  CheckCircle2,
} from 'lucide-react';
import { MerchantShell } from '@/components/layout/MerchantShell';
import { CreateMerchantForm } from '@/components/merchant/OnboardingCard';
import { CreateInvoiceModal } from '@/components/merchant/CreateInvoiceModal';
import { CopyButton, InlineAlert, Skeleton, StatusBadge } from '@/components/ui/Primitives';
import { useAuth } from '@/lib/auth/AuthContext';
import { listCurrencies, listInvoices } from '@/lib/api/endpoints';
import { ApiError, getFriendlyErrorMessage } from '@/lib/api/client';
import type { CreatedInvoice, Currency, Invoice, InvoiceStatus } from '@/lib/api/types';
import { formatFiatMinor, formatRelativeTime, formatUsdcRaw } from '@/lib/utils/amounts';
import { rememberCheckoutUrl } from '@/lib/utils/checkoutLinkCache';
import { cn } from '@/lib/utils';

const STATUS_FILTERS: { value: 'all' | InvoiceStatus; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'open', label: 'Open' },
  { value: 'partially_paid', label: 'Partially paid' },
  { value: 'paid', label: 'Paid' },
  { value: 'expired', label: 'Expired' },
  { value: 'cancelled', label: 'Cancelled' },
];

const VALID_STATUS_VALUES = new Set<string>(STATUS_FILTERS.map((s) => s.value));
const PAGE_SIZE = 20;

function InvoicesContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { sessionToken, merchants, activeMerchant, isLoadingMerchants } = useAuth();

  const rawStatusParam = searchParams.get('status') || 'all';
  const isInvalidStatusParam = !VALID_STATUS_VALUES.has(rawStatusParam);
  const statusFilter = isInvalidStatusParam ? 'all' : (rawStatusParam as 'all' | InvoiceStatus);

  const [offset, setOffset] = useState(0);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [currenciesMap, setCurrenciesMap] = useState<Map<string, Currency>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [justCreated, setJustCreated] = useState<CreatedInvoice | null>(null);

  useEffect(() => {
    listCurrencies().then((list) => {
      const map = new Map<string, Currency>();
      for (const c of list) map.set(c.code, c);
      setCurrenciesMap(map);
    }).catch(() => {});
  }, []);

  const fetchInvoices = useCallback(async () => {
    if (!sessionToken || !activeMerchant) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await listInvoices(sessionToken, {
        merchantId: activeMerchant.id,
        status: statusFilter === 'all' ? undefined : statusFilter,
        limit: PAGE_SIZE,
        offset,
      });
      setInvoices(data);
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'SESSION_EXPIRED' || err.code === 'ACCOUNT_INACTIVE')) return;
      setError(getFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [activeMerchant, offset, sessionToken, statusFilter]);

  useEffect(() => {
    if (!activeMerchant) { setLoading(false); return; }
    void fetchInvoices();
  }, [activeMerchant, fetchInvoices]);

  const handleStatusChange = (nextStatus: 'all' | InvoiceStatus) => {
    setOffset(0);
    if (nextStatus === 'all') router.push('/invoices');
    else router.push(`/invoices?status=${encodeURIComponent(nextStatus)}`);
  };

  const handleInvoiceCreated = (created: CreatedInvoice) => {
    rememberCheckoutUrl(created.id, created.checkoutUrl);
    setJustCreated(created);
    if (statusFilter === 'all' || statusFilter === 'open') {
      setInvoices((prev) => [created, ...prev.filter((i) => i.id !== created.id)]);
    } else {
      handleStatusChange('all');
    }
  };

  if (isLoadingMerchants) return <div className="space-y-4"><Skeleton className="h-10 w-48" /><Skeleton className="h-64 w-full" /></div>;

  if (merchants.length === 0) {
    return (
      <div className="mx-auto max-w-lg rounded-3xl border border-[#E6E3DE] bg-white p-8 mt-12 text-center shadow-sm">
        <h1 className="font-serif text-2xl font-semibold text-[#121214]">Create your profile</h1>
        <p className="mt-2 text-sm text-[#5C5C66]">Before issuing invoices, create a merchant profile and attach a wallet.</p>
        <div className="mt-6 text-left"><CreateMerchantForm redirectOnSuccess={false} /></div>
      </div>
    );
  }

  const formatAmount = (inv: Invoice) => {
    const c = currenciesMap.get(inv.currencyCode);
    const symbol = c?.symbol ?? `${inv.currencyCode} `;
    const decimals = c?.decimals ?? 2;
    return formatFiatMinor(inv.amountMinor, symbol, decimals);
  };

  return (
    <div className="flex flex-col h-full gap-6">
      {/* Fixed header block: title, refresh/create buttons, alerts, filter pills */}
      <div className="flex-shrink-0 space-y-6">
      {/* Page Header - Panze Style */}
      <div className="flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between pt-6">
        <div>
          <p className="text-sm font-medium text-[#9CA3AF] mb-1">Manage and track your payments</p>
          <h1 className="font-serif text-5xl font-semibold tracking-tight text-[#121214]">Invoices</h1>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => void fetchInvoices()}
            disabled={loading}
            className="flex h-11 w-11 items-center justify-center rounded-full border border-[#E6E3DE] bg-white text-[#5C5C66] hover:text-[#121214] hover:bg-[#F4F2EE] transition-colors shadow-sm"
            title="Refresh"
          >
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
          </button>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            disabled={activeMerchant?.status !== 'active'}
            className="inline-flex h-11 items-center gap-2 rounded-full bg-[#7C3AED] px-6 text-sm font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-50 transition-all shadow-sm shadow-[#7C3AED]/20"
          >
            <Plus className="h-4 w-4" />
            <span>Create invoice</span>
          </button>
        </div>
      </div>

      {/* Alerts */}
      {activeMerchant?.status === 'pending' && (
        <InlineAlert tone="warning" title="Complete setup to create invoices" message="Attach a verified settlement wallet to activate your account." />
      )}

      {justCreated && (
        <div className="rounded-3xl border border-emerald-200 bg-emerald-50/50 p-5 shadow-sm">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-sm font-semibold text-emerald-800">
                <CheckCircle2 className="h-4 w-4" />
                <span>Invoice created ({formatAmount(justCreated)})</span>
              </div>
              <p className="mt-2 truncate rounded-xl bg-white/60 px-3 py-2 font-mono text-xs text-[#121214] border border-emerald-100">
                {justCreated.checkoutUrl}
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <CopyButton value={justCreated.checkoutUrl} label="Copy link" copiedLabel="Copied!" size="md" />
              <button type="button" onClick={() => setJustCreated(null)} className="text-xs font-medium text-emerald-700 hover:text-emerald-900 px-2">Dismiss</button>
            </div>
          </div>
        </div>
      )}

      {/* Filter Pills */}
      <div className="flex items-center overflow-x-auto pb-2 no-scrollbar">
        <div className="flex space-x-2">
          {STATUS_FILTERS.map((f) => {
            const active = statusFilter === f.value;
            return (
              <button
                key={f.value}
                onClick={() => handleStatusChange(f.value)}
                className={cn(
                  'rounded-full px-5 py-2 text-sm font-medium transition-all whitespace-nowrap border',
                  active
                    ? 'bg-[#121214] text-white border-[#121214]'
                    : 'bg-white text-[#5C5C66] border-[#E6E3DE] hover:bg-[#F4F2EE] hover:text-[#121214]'
                )}
              >
                {f.label}
              </button>
            );
          })}
        </div>
      </div>

      {error && <InlineAlert tone="error" message={error} action={<button onClick={() => void fetchInvoices()} className="text-xs font-bold underline">Retry</button>} />}
      </div>
      {/* End fixed header block */}

      {/* Scrollable data region */}
      <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar">
      {loading ? (
        <div className="space-y-4">{[...Array(5)].map((_, i) => <Skeleton key={i} className="h-16 w-full rounded-2xl" />)}</div>
      ) : invoices.length === 0 ? (
        <div className="rounded-3xl border border-[#E6E3DE] bg-white px-6 py-24 text-center shadow-sm">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[#F4F2EE] text-[#5C5C66]">
            {statusFilter === 'all' ? <FileText className="h-6 w-6" /> : <AlertTriangle className="h-6 w-6" />}
          </div>
          <h2 className="mt-4 font-serif text-2xl font-semibold text-[#121214]">
            {statusFilter === 'all' ? 'No invoices yet' : `No ${statusFilter.replace('_', ' ')} invoices`}
          </h2>
          <p className="mt-2 text-sm text-[#5C5C66]">
            {statusFilter === 'all' ? 'Create your first invoice to get paid.' : 'Try another filter.'}
          </p>
        </div>
      ) : (
        <>
          <div className="hidden md:block w-full">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-[#E6E3DE] text-[11px] font-semibold uppercase tracking-widest text-[#9CA3AF]">
                  <th className="pb-4 font-medium pl-2">Invoice</th>
                  <th className="pb-4 font-medium">Status</th>
                  <th className="pb-4 font-medium">Amount</th>
                  <th className="pb-4 font-medium text-right">Settlement</th>
                  <th className="pb-4 font-medium text-right pr-2">Created</th>
                </tr>
              </thead>
              <tbody className="text-sm">
                {invoices.map((inv) => (
                  <tr
                    key={inv.id}
                    onClick={() => router.push(`/invoices/${inv.id}`)}
                    className="group cursor-pointer hover:bg-white/60 transition-colors border-b border-[#E6E3DE]/50 last:border-0"
                  >
                    <td className="py-5 pl-2 rounded-l-2xl">
                      <p className="font-semibold text-base text-[#121214] group-hover:text-[#7C3AED] transition-colors">
                        {inv.description || 'Untitled invoice'}
                      </p>
                      <p className="mt-0.5 font-mono text-[11px] text-[#9CA3AF]">#{inv.id.slice(0, 8)}</p>
                    </td>
                    <td className="py-5"><StatusBadge status={inv.status} /></td>
                    <td className="py-5 font-mono text-base font-medium text-[#121214]">
                      {formatAmount(inv)} <span className="text-xs text-[#9CA3AF] font-sans ml-1">{inv.currencyCode}</span>
                    </td>
                    <td className="py-5 text-right">
                      <p className="font-mono text-sm text-[#5C5C66]">{formatUsdcRaw(inv.settlementTargetRaw)} USDC</p>
                    </td>
                    <td className="py-5 text-right pr-2 rounded-r-2xl text-sm text-[#9CA3AF]">
                      {formatRelativeTime(inv.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile Cards */}
          <div className="space-y-3 md:hidden">
            {invoices.map((inv) => (
              <Link key={inv.id} href={`/invoices/${inv.id}`} className="block rounded-3xl border border-[#E6E3DE] bg-white p-5 shadow-sm active:scale-[0.98] transition-transform">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-[#121214]">{inv.description || 'Untitled invoice'}</p>
                    <p className="mt-1 text-xs text-[#9CA3AF]">#{inv.id.slice(0, 8)} · {formatRelativeTime(inv.createdAt)}</p>
                  </div>
                  <StatusBadge status={inv.status} />
                </div>
                <div className="mt-4 flex items-baseline justify-between border-t border-[#F4F2EE] pt-4">
                  <span className="font-mono text-lg font-semibold text-[#121214]">{formatAmount(inv)}</span>
                  <span className="font-mono text-xs text-[#5C5C66]">{formatUsdcRaw(inv.settlementTargetRaw)} USDC</span>
                </div>
              </Link>
            ))}
          </div>

          {/* Pagination */}
          {(offset > 0 || invoices.length === PAGE_SIZE) && (
            <div className="flex items-center justify-between pt-6">
              <button
                disabled={offset === 0 || loading}
                onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
                className="inline-flex h-10 items-center gap-2 rounded-full border border-[#E6E3DE] bg-white px-4 text-xs font-medium text-[#121214] hover:bg-[#F4F2EE] disabled:opacity-40 transition-colors shadow-sm"
              >
                <ChevronLeft className="h-4 w-4" /> Previous
              </button>
              <span className="text-xs font-medium text-[#9CA3AF]">Page {offset / PAGE_SIZE + 1}</span>
              <button
                disabled={invoices.length < PAGE_SIZE || loading}
                onClick={() => setOffset((o) => o + PAGE_SIZE)}
                className="inline-flex h-10 items-center gap-2 rounded-full border border-[#E6E3DE] bg-white px-4 text-xs font-medium text-[#121214] hover:bg-[#F4F2EE] disabled:opacity-40 transition-colors shadow-sm"
              >
                Next <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}
        </>
      )}
      </div>
      {/* End scrollable data region */}

      <CreateInvoiceModal open={createOpen} onClose={() => setCreateOpen(false)} onCreated={handleInvoiceCreated} />
    </div>
  );
}

export default function InvoicesPage() {
  return (
    <MerchantShell>
      <Suspense fallback={<div className="space-y-4"><Skeleton className="h-10 w-48" /><Skeleton className="h-64 w-full" /></div>}>
        <InvoicesContent />
      </Suspense>
    </MerchantShell>
  );
}
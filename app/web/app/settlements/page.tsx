'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronLeft, ChevronRight, Landmark, RefreshCw } from 'lucide-react';
import { MerchantShell } from '@/components/layout/MerchantShell';
import {
  AddressDisplay,
  InlineAlert,
  Skeleton,
  StatusBadge,
} from '@/components/ui/Primitives';
import { useAuth } from '@/lib/auth/AuthContext';
import { listSettlements } from '@/lib/api/endpoints';
import { ApiError, getFriendlyErrorMessage } from '@/lib/api/client';
import type { Settlement } from '@/lib/api/types';
import { formatRelativeTime, formatUsdcRaw } from '@/lib/utils/amounts';
import { cn } from '@/lib/utils';

const PAGE_SIZE = 20;

export default function SettlementsPage() {
  const router = useRouter();
  const { sessionToken, activeMerchant, isLoadingMerchants } = useAuth();

  const [offset, setOffset] = useState(0);
  const [settlements, setSettlements] = useState<Settlement[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchSettlements = useCallback(async () => {
    if (!sessionToken || !activeMerchant) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await listSettlements(sessionToken, {
        merchantId: activeMerchant.id,
        limit: PAGE_SIZE,
        offset,
      });
      setSettlements(data);
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'SESSION_EXPIRED' || err.code === 'ACCOUNT_INACTIVE')) {
        return;
      }
      setError(getFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [activeMerchant, offset, sessionToken]);

  useEffect(() => {
    if (!activeMerchant) {
      setLoading(false);
      return;
    }
    void fetchSettlements();
  }, [activeMerchant, fetchSettlements]);

  return (
    <MerchantShell>
      <div className="flex flex-col h-full gap-6">
        {/* Fixed header block */}
        <div className="flex-shrink-0 space-y-6">
        {/* Page Header - Panze Style */}
        <div className="flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between pt-6">
          <div>
            <p className="text-sm font-medium text-[#9CA3AF] mb-1">Manage and track your incoming funds</p>
            <h1 className="font-serif text-5xl font-semibold tracking-tight text-[#121214]">Settlements</h1>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => void fetchSettlements()}
              disabled={loading}
              className="flex h-11 w-11 items-center justify-center rounded-full border border-[#E6E3DE] bg-white text-[#5C5C66] hover:text-[#121214] hover:bg-[#F4F2EE] transition-colors shadow-sm"
              title="Refresh"
            >
              <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
            </button>
          </div>
        </div>

        {error && (
          <InlineAlert
            tone="error"
            message={error}
            action={
              <button
                type="button"
                onClick={() => void fetchSettlements()}
                className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-900 hover:bg-red-50"
              >
                Retry
              </button>
            }
          />
        )}
        </div>
        {/* End fixed header block */}

        {/* Scrollable data region */}
        <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar">
        {loading || isLoadingMerchants ? (
          <div className="space-y-4">
            {[...Array(5)].map((_, idx) => (
              <Skeleton key={idx} className="h-16 w-full rounded-2xl" />
            ))}
          </div>
        ) : settlements.length === 0 ? (
          <div className="rounded-2xl border border-[#E6E3DE] bg-white px-6 py-24 text-center shadow-sm">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[#F4F2EE] text-[#5C5C66]">
              <Landmark className="h-6 w-6" aria-hidden="true" />
            </div>
            <h2 className="mt-4 font-serif text-2xl font-semibold text-[#121214]">
              No settlements yet
            </h2>
            <p className="mt-2 text-sm text-[#5C5C66]">
              Settlements will appear here once a customer pays.
            </p>
          </div>
        ) : (
          <>
            {/* Desktop & Tablet Table (Borderless) */}
            <div className="hidden md:block w-full">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b border-[#E6E3DE] text-[11px] font-semibold uppercase tracking-widest text-[#9CA3AF]">
                    <th className="pb-4 font-medium pl-2">Settlement</th>
                    <th className="pb-4 font-medium">Status</th>
                    <th className="pb-4 font-medium text-right">Received</th>
                    <th className="pb-4 font-medium text-right">Surplus</th>
                    <th className="pb-4 font-medium pl-8">Wallet</th>
                    <th className="pb-4 font-medium text-right pr-2">Verified</th>
                  </tr>
                </thead>
                <tbody className="text-sm">
                  {settlements.map((s) => (
                    <tr
                      key={s.id}
                      onClick={() => router.push(`/settlements/${s.id}`)}
                      className="group cursor-pointer hover:bg-white transition-colors border-b border-[#E6E3DE] last:border-0"
                    >
                      <td className="py-5 pl-2 rounded-l-2xl">
                        <p className="text-base font-medium text-[#121214]">
                          {s.id.slice(0, 8)}
                        </p>
                        <p className="mt-0.5 text-[11px] text-[#9CA3AF]">
                          Invoice {s.invoiceId.slice(0, 8)}
                        </p>
                      </td>
                      <td className="py-5">
                        <StatusBadge status={s.status} />
                      </td>
                      <td className="py-5 text-right font-mono text-base font-medium text-[#121214]">
                        {formatUsdcRaw(s.amountRaw)} <span className="text-xs text-[#9CA3AF] font-sans ml-1">USDC</span>
                      </td>
                      <td className="py-5 text-right font-mono text-sm tabular-nums text-[#5C5C66]">
                        {BigInt(s.surplusRaw) > BigInt(0) ? (
                          <span className="text-emerald-600">+{formatUsdcRaw(s.surplusRaw)}</span>
                        ) : (
                          <span className="text-[#9CA3AF]">—</span>
                        )}
                      </td>
                      <td className="py-5 pl-8" onClick={(e) => e.stopPropagation()}>
                        <AddressDisplay value={s.merchantWallet} explorerLink />
                      </td>
                      <td className="py-5 text-right pr-2 rounded-r-2xl text-sm text-[#9CA3AF] whitespace-nowrap">
                        {formatRelativeTime(s.verifiedAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile Cards */}
            <div className="space-y-3 md:hidden">
              {settlements.map((s) => (
                <Link
                  key={s.id}
                  href={`/settlements/${s.id}`}
                  className="block rounded-2xl border border-[#E6E3DE] bg-white p-5 shadow-sm active:scale-[0.98] transition-transform"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="font-mono text-xl font-semibold tabular-nums text-[#121214]">
                        {formatUsdcRaw(s.amountRaw)} USDC
                      </p>
                      <p className="mt-1 text-xs text-[#9CA3AF]">
                        {formatRelativeTime(s.verifiedAt)} · {s.network}
                      </p>
                    </div>
                    <StatusBadge status={s.status} />
                  </div>
                </Link>
              ))}
            </div>

            {/* Pagination */}
            {(offset > 0 || settlements.length === PAGE_SIZE) && (
              <div className="flex items-center justify-between pt-6">
                <button
                  type="button"
                  disabled={offset === 0 || loading}
                  onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
                  className="inline-flex h-10 items-center gap-2 rounded-full border border-[#E6E3DE] bg-white px-4 text-xs font-medium text-[#121214] hover:bg-[#F4F2EE] disabled:opacity-40 transition-colors shadow-sm"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                  <span>Previous</span>
                </button>
                <span className="text-xs font-medium text-[#9CA3AF]">
                  Page {offset / PAGE_SIZE + 1}
                </span>
                <button
                  type="button"
                  disabled={settlements.length < PAGE_SIZE || loading}
                  onClick={() => setOffset((o) => o + PAGE_SIZE)}
                  className="inline-flex h-10 items-center gap-2 rounded-full border border-[#E6E3DE] bg-white px-4 text-xs font-medium text-[#121214] hover:bg-[#F4F2EE] disabled:opacity-40 transition-colors shadow-sm"
                >
                  <span>Next</span>
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            )}
          </>
        )}
        </div>
        {/* End scrollable data region */}
      </div>
    </MerchantShell>
  );
}
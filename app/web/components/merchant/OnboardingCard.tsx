'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, ArrowRight, ChevronDown } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthContext';
import { createMerchant, listCurrencies } from '@/lib/api/endpoints';
import { getFriendlyErrorMessage } from '@/lib/api/client';
import type { Currency } from '@/lib/api/types';
import { InlineAlert } from '@/components/ui/Primitives';

const inputBase =
  'mt-2 w-full min-h-[52px] rounded-2xl border border-[#E6E3DE] bg-[#FAF9F7] px-4 py-3 text-sm text-[#121214] placeholder:text-[#9CA3AF] transition-all duration-150 focus:outline-none focus:border-[#7C3AED] focus:bg-white focus:ring-4 focus:ring-[#7C3AED]/10 disabled:opacity-50';

const labelBase =
  'block text-[11px] font-semibold uppercase tracking-[0.14em] text-[#5C5C66]';

export function CreateMerchantForm({
  onCreated,
  redirectOnSuccess = true,
}: {
  onCreated?: () => void;
  redirectOnSuccess?: boolean;
}) {
  const router = useRouter();
  const { sessionToken, refreshMerchants, setActiveMerchantId } = useAuth();

  const [name, setName] = useState('');
  const [defaultCurrency, setDefaultCurrency] = useState('USD');
  const [currencies, setCurrencies] = useState<Currency[]>([]);
  const [loadingCurrencies, setLoadingCurrencies] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    listCurrencies()
      .then((list) => {
        if (!active) return;
        setCurrencies(list);
        if (list.length > 0 && !list.some((c) => c.code === 'USD')) {
          setDefaultCurrency(list[0].code);
        }
      })
      .catch(() => {
        // Currencies optional on merchant create
      })
      .finally(() => {
        if (active) setLoadingCurrencies(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionToken) return;

    const trimmedName = name.trim();
    if (trimmedName.length < 2) {
      setError('Enter a business or merchant name (at least 2 characters).');
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const created = await createMerchant(sessionToken, {
        name: trimmedName,
        defaultCurrency: defaultCurrency || null,
      });
      await refreshMerchants();
      setActiveMerchantId(created.id);
      onCreated?.();
      if (redirectOnSuccess) {
        router.push('/invoices');
      }
    } catch (err) {
      setError(getFriendlyErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const disabled = submitting || !name.trim();

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-6">
      {error && <InlineAlert tone="error" message={error} />}

      <div>
        <label htmlFor="merchant-name" className={labelBase}>
          Business name
        </label>
        <input
          id="merchant-name"
          type="text"
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Priya's Design Studio"
          className={inputBase}
          autoComplete="organization"
        />
      </div>

      <div>
        <label htmlFor="merchant-currency" className={labelBase}>
          Default pricing currency
        </label>
        <div className="relative">
          <select
            id="merchant-currency"
            value={defaultCurrency}
            onChange={(e) => setDefaultCurrency(e.target.value)}
            disabled={loadingCurrencies}
            className={`${inputBase} cursor-pointer appearance-none pr-10`}
          >
            {currencies.length === 0 ? (
              <option value="">No default</option>
            ) : (
              <>
                {currencies.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code} — {c.name} ({c.symbol})
                  </option>
                ))}
                <option value="">None</option>
              </>
            )}
          </select>
          <ChevronDown
            className="pointer-events-none absolute right-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[#5C5C66]"
            aria-hidden="true"
          />
        </div>
      </div>

      <button
        type="submit"
        disabled={disabled}
        className="inline-flex min-h-[52px] w-full items-center justify-center gap-2 rounded-2xl bg-[#7C3AED] px-6 py-3.5 text-sm font-semibold text-white shadow-sm transition-all duration-150 hover:bg-[#6D28D9] disabled:cursor-not-allowed disabled:bg-[#E6E3DE] disabled:text-[#9CA3AF] disabled:shadow-none"
      >
        {submitting ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>Creating profile…</span>
          </>
        ) : (
          <>
            <span>Create merchant profile</span>
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </>
        )}
      </button>
    </form>
  );
}
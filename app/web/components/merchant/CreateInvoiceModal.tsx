'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, RefreshCw, X } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthContext';
import { createInvoice, listCurrencies } from '@/lib/api/endpoints';
import { ApiError, getFriendlyErrorMessage } from '@/lib/api/client';
import type { CreatedInvoice, Currency } from '@/lib/api/types';
import { parseHumanAmountToRaw } from '@/lib/utils/amounts';
import { InlineAlert } from '@/components/ui/Primitives';

const EXPIRY_OPTIONS = [
  { label: '15 minutes', seconds: 900 },
  { label: '30 minutes (default)', seconds: 1800 },
  { label: '1 hour', seconds: 3600 },
  { label: '24 hours', seconds: 86400 },
  { label: '7 days', seconds: 604800 },
] as const;

export function CreateInvoiceModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (invoice: CreatedInvoice) => void;
}) {
  const { sessionToken, activeMerchant } = useAuth();

  const [currencies, setCurrencies] = useState<Currency[]>([]);
  const [loadingCurrencies, setLoadingCurrencies] = useState(true);
  const [currenciesError, setCurrenciesError] = useState<string | null>(null);

  const [currencyCode, setCurrencyCode] = useState<string>('');
  const [amountInput, setAmountInput] = useState('');
  const [description, setDescription] = useState('');
  const [expirySeconds, setExpirySeconds] = useState<number>(1800);

  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => crypto.randomUUID());
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<{ message: string; isPriceError: boolean } | null>(null);

  const loadEnabledCurrencies = async () => {
    setLoadingCurrencies(true);
    setCurrenciesError(null);
    try {
      const enabled = await listCurrencies();
      setCurrencies(enabled);
      const preferred =
        activeMerchant?.defaultCurrency &&
        enabled.some((c) => c.code === activeMerchant.defaultCurrency)
          ? activeMerchant.defaultCurrency
          : enabled[0]?.code ?? '';
      setCurrencyCode((prev) => (prev && enabled.some((c) => c.code === prev) ? prev : preferred));
    } catch (err) {
      setCurrenciesError(getFriendlyErrorMessage(err));
    } finally {
      setLoadingCurrencies(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setAmountInput('');
    setDescription('');
    setExpirySeconds(1800);
    setSubmitError(null);
    setIdempotencyKey(crypto.randomUUID());
    void loadEnabledCurrencies();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeMerchant?.defaultCurrency]);

  useEffect(() => {
    if (!open) return;
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [onClose, open, submitting]);

  const selectedCurrency = useMemo(
    () => currencies.find((c) => c.code === currencyCode) ?? null,
    [currencies, currencyCode],
  );

  const amountValidation = useMemo(() => {
    if (!amountInput.trim()) return null;
    const decimals = selectedCurrency?.decimals ?? 2;
    return parseHumanAmountToRaw(amountInput, decimals);
  }, [amountInput, selectedCurrency?.decimals]);

  const isAmountValid = Boolean(amountValidation && amountValidation.ok);

  // Regenerate idempotency key whenever form inputs change so distinct invoices never collide
  const updateFormField = <T,>(setter: React.Dispatch<React.SetStateAction<T>>, value: T) => {
    setter(value);
    setIdempotencyKey(crypto.randomUUID());
    if (submitError) setSubmitError(null);
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!sessionToken || !activeMerchant || !selectedCurrency) return;
    if (!amountValidation || !amountValidation.ok) return;

    setSubmitting(true);
    setSubmitError(null);

    try {
      const { invoice } = await createInvoice(
        sessionToken,
        {
          merchantId: activeMerchant.id,
          amountMinor: amountValidation.raw,
          currencyCode: selectedCurrency.code,
          description: description.trim() ? description.trim() : undefined,
          expirySeconds,
        },
        idempotencyKey,
      );
      onCreated(invoice);
      onClose();
    } catch (err) {
      const isPriceError =
        err instanceof ApiError &&
        (err.code === 'PRICE_STALE' || err.code === 'PRICE_UNAVAILABLE' || err.code === 'PRICE_UNKNOWN');
      setSubmitError({
        message: getFriendlyErrorMessage(err),
        isPriceError,
      });
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-invoice-title"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
    >
      <div className="w-full max-w-lg rounded-t-2xl border border-[#E6E3DE] bg-white p-6 shadow-xl sm:rounded-2xl max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="create-invoice-title" className="font-serif text-2xl font-semibold text-[#121214]">
              Create invoice
            </h2>
            <p className="mt-1 text-xs text-[#5C5C66]">
              Price in fiat. Customers pay with Solana assets; you settle in USDC.
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close modal"
            className="rounded-lg p-2 text-[#5C5C66] hover:bg-[#F4F2EE] hover:text-[#121214]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-6 space-y-4">
          {currenciesError && (
            <InlineAlert
              tone="error"
              message={currenciesError}
              action={
                <button
                  type="button"
                  onClick={() => void loadEnabledCurrencies()}
                  className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-medium text-red-800 hover:bg-red-50"
                >
                  <RefreshCw className="h-3 w-3" />
                  Retry
                </button>
              }
            />
          )}

          {submitError && (
            <InlineAlert
              tone="error"
              message={submitError.message}
              action={
                submitError.isPriceError ? (
                  <button
                    type="button"
                    onClick={() => void handleSubmit()}
                    disabled={submitting}
                    className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-900 hover:bg-red-50"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Retry
                  </button>
                ) : undefined
              }
            />
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="invoice-currency"
                className="block text-xs font-semibold uppercase tracking-wider text-[#5C5C66]"
              >
                Pricing currency
              </label>
              <select
                id="invoice-currency"
                value={currencyCode}
                onChange={(e) => updateFormField(setCurrencyCode, e.target.value)}
                disabled={loadingCurrencies || currencies.length === 0}
                className="mt-1.5 w-full min-h-[44px] rounded-xl border border-[#E6E3DE] bg-white px-3 py-2.5 text-sm text-[#121214]"
              >
                {loadingCurrencies ? (
                  <option value="">Loading currencies…</option>
                ) : currencies.length === 0 ? (
                  <option value="">No enabled currencies</option>
                ) : (
                  currencies.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code} ({c.symbol}) — {c.name}
                    </option>
                  ))
                )}
              </select>
            </div>

            <div>
              <label
                htmlFor="invoice-amount"
                className="block text-xs font-semibold uppercase tracking-wider text-[#5C5C66]"
              >
                Amount in {selectedCurrency?.code || 'currency'}
              </label>
              <div className="relative mt-1.5">
                {selectedCurrency?.symbol && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 font-mono text-sm text-[#5C5C66]"
                  >
                    {selectedCurrency.symbol}
                  </span>
                )}
                <input
                  id="invoice-amount"
                  type="text"
                  inputMode={selectedCurrency?.decimals === 0 ? 'numeric' : 'decimal'}
                  value={amountInput}
                  onChange={(e) => updateFormField(setAmountInput, e.target.value)}
                  placeholder={selectedCurrency?.decimals === 0 ? '5000' : '100.00'}
                  aria-invalid={Boolean(amountValidation && !amountValidation.ok)}
                  aria-describedby="invoice-amount-error"
                  className="w-full min-h-[44px] rounded-xl border border-[#E6E3DE] bg-white pl-9 pr-3.5 py-2.5 font-mono text-sm tabular-nums text-[#121214] placeholder:text-[#9CA3AF]"
                />
              </div>
              {amountValidation && !amountValidation.ok && (
                <p
                  id="invoice-amount-error"
                  aria-live="polite"
                  className="mt-1.5 text-xs font-medium text-red-600"
                >
                  {amountValidation.error}
                </p>
              )}
            </div>
          </div>

          <div>
            <label
              htmlFor="invoice-description"
              className="block text-xs font-semibold uppercase tracking-wider text-[#5C5C66]"
            >
              Description <span className="font-normal normal-case">(optional)</span>
            </label>
            <input
              id="invoice-description"
              type="text"
              maxLength={240}
              value={description}
              onChange={(e) => updateFormField(setDescription, e.target.value)}
              placeholder="Brand identity & design sprint"
              className="mt-1.5 w-full min-h-[44px] rounded-xl border border-[#E6E3DE] bg-white px-3.5 py-2.5 text-sm text-[#121214] placeholder:text-[#9CA3AF]"
            />
          </div>

          <div>
            <label
              htmlFor="invoice-expiry"
              className="block text-xs font-semibold uppercase tracking-wider text-[#5C5C66]"
            >
              Expires in
            </label>
            <select
              id="invoice-expiry"
              value={expirySeconds}
              onChange={(e) => updateFormField(setExpirySeconds, Number(e.target.value))}
              className="mt-1.5 w-full min-h-[44px] rounded-xl border border-[#E6E3DE] bg-white px-3 py-2.5 text-sm text-[#121214]"
            >
              {EXPIRY_OPTIONS.map((opt) => (
                <option key={opt.seconds} value={opt.seconds}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="mt-6 flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="min-h-[44px] rounded-xl border border-[#E6E3DE] bg-white px-4 py-2.5 text-sm font-medium text-[#121214] hover:bg-[#F4F2EE] disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || !isAmountValid || !selectedCurrency}
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-[#7C3AED] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-50 transition-colors"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              <span>{submitting ? 'Creating invoice…' : 'Create invoice'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

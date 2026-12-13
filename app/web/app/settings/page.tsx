'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import {
  CheckCircle2,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import { MerchantShell } from '@/components/layout/MerchantShell';
import { CreateMerchantForm } from '@/components/merchant/OnboardingCard';
import {
  AddressDisplay,
  InlineAlert,
  Skeleton,
  StatusBadge,
} from '@/components/ui/Primitives';
import { WalletPickerModal } from '@/components/wallet/WalletPickerModal';
import { useAuth } from '@/lib/auth/AuthContext';
import {
  attachSettlementWallet,
  listCurrencies,
  listSettlementWallets,
  updateMerchant,
} from '@/lib/api/endpoints';
import { ApiError, getFriendlyErrorMessage } from '@/lib/api/client';
import type {
  AttachSettlementWalletResponse,
  Currency,
  SettlementWallet,
} from '@/lib/api/types';
import { ENV } from '@/lib/config/env';
import { formatAbsoluteTime } from '@/lib/utils/amounts';
import { cn } from '@/lib/utils';

export default function SettingsPage() {
  const { connected, publicKey } = useWallet();
  const [walletPickerOpen, setWalletPickerOpen] = useState(false);
  const {
    sessionToken,
    merchants,
    activeMerchant,
    setActiveMerchantId,
    refreshMerchants,
    isLoadingMerchants,
  } = useAuth();

  const [currencies, setCurrencies] = useState<Currency[]>([]);
  const [nameInput, setNameInput] = useState('');
  const [currencyInput, setCurrencyInput] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [activating, setActivating] = useState(false);
  const [profileMessage, setProfileMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  const [wallets, setWallets] = useState<SettlementWallet[]>([]);
  const [loadingWallets, setLoadingWallets] = useState(true);
  const [setAsPrimary, setSetAsPrimary] = useState(true);
  const [attachingWallet, setAttachingWallet] = useState(false);
  const [attachResult, setAttachResult] = useState<AttachSettlementWalletResponse | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);

  const [showNewMerchantForm, setShowNewMerchantForm] = useState(false);

  useEffect(() => {
    listCurrencies()
      .then(setCurrencies)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!activeMerchant) return;
    setNameInput(activeMerchant.name);
    setCurrencyInput(activeMerchant.defaultCurrency ?? '');
    setProfileMessage(null);
    setAttachResult(null);
    setWalletError(null);
  }, [activeMerchant]);

  const loadWallets = useCallback(async () => {
    if (!sessionToken || !activeMerchant) {
      setLoadingWallets(false);
      return;
    }
    setLoadingWallets(true);
    try {
      const list = await listSettlementWallets(sessionToken, activeMerchant.id);
      setWallets(list);
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'SESSION_EXPIRED' || err.code === 'ACCOUNT_INACTIVE')) {
        return;
      }
      setWalletError(getFriendlyErrorMessage(err));
    } finally {
      setLoadingWallets(false);
    }
  }, [activeMerchant, sessionToken]);

  useEffect(() => {
    void loadWallets();
  }, [loadWallets]);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionToken || !activeMerchant) return;
    setSavingProfile(true);
    setProfileMessage(null);
    try {
      await updateMerchant(sessionToken, activeMerchant.id, {
        name: nameInput.trim(),
        defaultCurrency: currencyInput || null,
      });
      await refreshMerchants();
      setProfileMessage({ tone: 'success', text: 'Merchant profile updated.' });
    } catch (err) {
      setProfileMessage({ tone: 'error', text: getFriendlyErrorMessage(err) });
    } finally {
      setSavingProfile(false);
    }
  };

  const handleActivateMerchant = async () => {
    if (!sessionToken || !activeMerchant) return;
    setActivating(true);
    setProfileMessage(null);
    try {
      await updateMerchant(sessionToken, activeMerchant.id, { status: 'active' });
      await refreshMerchants();
      setProfileMessage({ tone: 'success', text: 'Merchant profile activated. You can now create invoices.' });
    } catch (err) {
      setProfileMessage({ tone: 'error', text: getFriendlyErrorMessage(err) });
    } finally {
      setActivating(false);
    }
  };

  const handleAttachConnectedWallet = async () => {
    if (!sessionToken || !activeMerchant) return;
    if (!connected || !publicKey) {
      setWalletPickerOpen(true);
      return;
    }

    setAttachingWallet(true);
    setWalletError(null);
    setAttachResult(null);

    try {
      const res = await attachSettlementWallet(sessionToken, activeMerchant.id, {
        address: publicKey.toBase58(),
        network: ENV.solanaCluster,
        setAsPrimary,
      });
      setAttachResult(res);
      await loadWallets();
    } catch (err) {
      setWalletError(getFriendlyErrorMessage(err));
    } finally {
      setAttachingWallet(false);
    }
  };

  const hasPrimaryWallet = wallets.some((w) => w.isPrimary);

  return (
    <MerchantShell>
      <div className="space-y-6">
        {/* Page Header */}
        <div className="flex flex-col gap-4 pt-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-sm font-medium text-[#9CA3AF] mb-1">
              Manage profiles, pricing currency, and settlement wallets
            </p>
            <h1 className="font-serif text-5xl font-semibold tracking-tight text-[#121214]">
              Settings
            </h1>
          </div>

          <button
            type="button"
            onClick={() => setShowNewMerchantForm((v) => !v)}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-[#E6E3DE] bg-white px-4 py-2 text-xs font-semibold text-[#121214] hover:bg-[#F4F2EE] transition-colors"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{showNewMerchantForm ? 'Hide form' : 'New merchant profile'}</span>
          </button>
        </div>

        {(showNewMerchantForm || (!isLoadingMerchants && merchants.length === 0)) && (
          <div className="rounded-2xl border border-[#E6E3DE] bg-white p-6">
            <h2 className="font-serif text-xl font-semibold text-[#121214]">
              Create merchant profile
            </h2>
            <div className="mt-4 max-w-lg">
              <CreateMerchantForm
                redirectOnSuccess={false}
                onCreated={() => setShowNewMerchantForm(false)}
              />
            </div>
          </div>
        )}

        {merchants.length > 1 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-[#5C5C66]">
              Active profile:
            </span>
            {merchants.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setActiveMerchantId(m.id)}
                className={cn(
                  'min-h-[36px] rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                  m.id === activeMerchant?.id
                    ? 'bg-[#121214] text-white'
                    : 'border border-[#E6E3DE] bg-white text-[#5C5C66] hover:bg-[#F4F2EE]',
                )}
              >
                {m.name}
              </button>
            ))}
          </div>
        )}

        {activeMerchant && (
          <div className="grid gap-5 lg:grid-cols-2">
            {/* ============================================
                Merchant profile
                ============================================ */}
            <section className="rounded-2xl border border-[#E6E3DE] bg-white p-5 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-serif text-xl font-semibold text-[#121214]">
                  Merchant profile
                </h2>
                {activeMerchant.status === 'active' ? (
                  <CheckCircle2 className="h-5 w-5 text-emerald-500 shrink-0" aria-label="Active" />
                ) : (
                  <StatusBadge status={activeMerchant.status} />
                )}
              </div>

              {profileMessage && (
                <InlineAlert tone={profileMessage.tone} message={profileMessage.text} />
              )}

              {activeMerchant.status === 'pending' && (
                <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-4 space-y-3">
                  <div className="flex items-start gap-2.5">
                    <ShieldCheck className="mt-0.5 h-4 w-4 text-amber-800 shrink-0" aria-hidden="true" />
                    <p className="text-xs text-amber-950">
                      Attach a settlement wallet, then activate your merchant account.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={activating || !hasPrimaryWallet}
                    onClick={() => void handleActivateMerchant()}
                    className="inline-flex min-h-[40px] items-center gap-2 rounded-xl bg-[#7C3AED] px-4 py-2 text-xs font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-45 transition-colors"
                  >
                    {activating ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {hasPrimaryWallet ? 'Activate merchant' : 'Attach settlement wallet first'}
                    </span>
                  </button>
                </div>
              )}

              <form onSubmit={(e) => void handleSaveProfile(e)} className="space-y-4">
                <div>
                  <label
                    htmlFor="settings-name"
                    className="block text-xs font-semibold uppercase tracking-wider text-[#5C5C66]"
                  >
                    Business name
                  </label>
                  <input
                    id="settings-name"
                    type="text"
                    required
                    value={nameInput}
                    onChange={(e) => setNameInput(e.target.value)}
                    className="mt-1.5 w-full min-h-[44px] rounded-xl border border-[#E6E3DE] bg-white px-3.5 py-2.5 text-sm text-[#121214]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="settings-currency"
                    className="block text-xs font-semibold uppercase tracking-wider text-[#5C5C66]"
                  >
                    Default pricing currency
                  </label>
                  <select
                    id="settings-currency"
                    value={currencyInput}
                    onChange={(e) => setCurrencyInput(e.target.value)}
                    className="mt-1.5 w-full min-h-[44px] rounded-xl border border-[#E6E3DE] bg-white px-3 py-2.5 text-sm text-[#121214]"
                  >
                    <option value="">None</option>
                    {currencies.map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.code} — {c.name} ({c.symbol})
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="submit"
                  disabled={savingProfile || !nameInput.trim()}
                  className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-[#7C3AED] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-50 transition-colors"
                >
                  {savingProfile && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                  <span>Save profile</span>
                </button>
              </form>
            </section>

            {/* ============================================
                Settlement wallets
                ============================================ */}
            <section className="rounded-2xl border border-[#E6E3DE] bg-white p-5 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-serif text-xl font-semibold text-[#121214]">
                  Settlement wallets
                </h2>
                <button
                  type="button"
                  onClick={() => void loadWallets()}
                  disabled={loadingWallets}
                  aria-label="Refresh settlement wallets"
                  className="rounded-lg p-2 text-[#5C5C66] hover:bg-[#F4F2EE] transition-colors"
                >
                  <RefreshCw className={cn('h-4 w-4', loadingWallets && 'animate-spin')} />
                </button>
              </div>

              {walletError && <InlineAlert tone="error" message={walletError} />}

              {attachResult && attachResult.usdcAtaStatus === 'missing' && (
                <InlineAlert
                  tone="warning"
                  title="USDC account will be created on first payment"
                  message={
                    attachResult.warning ||
                    'This wallet has not received USDC yet. The first incoming payment will initialize it automatically.'
                  }
                />
              )}

              {loadingWallets ? (
                <Skeleton className="h-16 w-full" />
              ) : wallets.length === 0 ? (
                <>
                  <p className="rounded-xl border border-dashed border-[#E6E3DE] p-5 text-center text-xs text-[#5C5C66]">
                    No settlement wallets attached yet.
                  </p>

                  <div className="border-t border-[#E6E3DE] pt-6 space-y-3">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[#5C5C66]">
                      Attach connected wallet
                    </h3>
                    {connected && publicKey ? (
                      <div className="space-y-3">
                        <div className="flex items-center justify-between rounded-xl border border-[#E6E3DE] bg-[#FAF9F7] px-3.5 py-2.5 text-xs">
                          <span className="text-[#5C5C66]">Connected ({ENV.solanaCluster})</span>
                          <AddressDisplay value={publicKey.toBase58()} />
                        </div>

                        <label className="flex items-center gap-2 text-xs text-[#121214] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={setAsPrimary}
                            onChange={(e) => setSetAsPrimary(e.target.checked)}
                            className="h-4 w-4 rounded border-[#E6E3DE] accent-[#7C3AED]"
                          />
                          <span>Set as primary settlement wallet</span>
                        </label>

                        <button
                          type="button"
                          disabled={attachingWallet}
                          onClick={() => void handleAttachConnectedWallet()}
                          className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[#7C3AED] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-50 transition-colors"
                        >
                          {attachingWallet && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                          <span>Attach settlement wallet</span>
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setWalletPickerOpen(true)}
                        className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[#7C3AED] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#6D28D9] transition-colors"
                      >
                        <Wallet className="h-4 w-4" aria-hidden="true" />
                        <span>Connect wallet to attach</span>
                      </button>
                    )}
                  </div>
                </>
              ) : (
                /* Wallet(s) attached — show list only, hide the attach form */
                <div className="space-y-2.5">
                  {wallets.map((w) => (
                    <div
                      key={w.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#E6E3DE] bg-[#FAF9F7] p-3.5"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <AddressDisplay value={w.address} explorerLink />
                          {w.isPrimary && (
                            <span className="rounded bg-[#EDE9FE] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[#5B21B6]">
                              Primary
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-[11px] text-[#9CA3AF]">
                          Verified {formatAbsoluteTime(w.verifiedAt)}
                        </p>
                      </div>
                      <CheckCircle2 className="h-5 w-5 text-emerald-500 shrink-0" aria-label="Verified" />
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        <WalletPickerModal open={walletPickerOpen} onClose={() => setWalletPickerOpen(false)} />
      </div>
    </MerchantShell>
  );
}
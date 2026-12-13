'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useWallet } from '@solana/wallet-adapter-react';
import {
  ArrowLeft,
  Ban,
  ChevronDown,
  Loader2,
  PenLine,
  Plus,
  Send,
  Wallet,
} from 'lucide-react';
import { MerchantShell } from '@/components/layout/MerchantShell';
import {
  AddressDisplay,
  ConfirmModal,
  InlineAlert,
  Skeleton,
  StatusBadge,
} from '@/components/ui/Primitives';
import { WalletPickerModal } from '@/components/wallet/WalletPickerModal';
import { useAuth } from '@/lib/auth/AuthContext';
import {
  authorizeRefund,
  cancelRefund,
  createRefund,
  getRefundMessage,
  getRefundStatus,
  getSettlementRefundable,
  listSettlementRefunds,
  listSettlements,
  prepareRefund,
  submitRefund,
} from '@/lib/api/endpoints';
import { ApiError, getFriendlyErrorMessage } from '@/lib/api/client';
import type { Refund, RefundableBalance, Settlement } from '@/lib/api/types';
import {
  formatAbsoluteTime,
  formatRelativeTime,
  formatUsdcRaw,
  parseHumanAmountToRaw,
} from '@/lib/utils/amounts';
import {
  isValidSolanaAddress,
  isWalletRejectionError,
  signExactUtf8Message,
  signPreparedVersionedTransaction,
} from '@/lib/solana/transactions';

const IN_FLIGHT_REFUND_STATUSES = new Set(['submitted', 'pending_reconciliation']);

export default function SettlementDetailPage() {
  const params = useParams<{ id: string }>();
  const settlementId = params?.id;
  const { sessionToken, activeMerchant } = useAuth();
  const { connected, publicKey, signMessage, signTransaction } = useWallet();
  const [walletPickerOpen, setWalletPickerOpen] = useState(false);

  const [settlement, setSettlement] = useState<Settlement | null>(null);
  const [refundable, setRefundable] = useState<RefundableBalance | null>(null);
  const [refunds, setRefunds] = useState<Refund[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Create refund form (hidden until user clicks "Create refund")
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [destinationWallet, setDestinationWallet] = useState('');
  const [amountInput, setAmountInput] = useState('');
  const [creatingRefund, setCreatingRefund] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Action states per refund ID
  const [busyRefundId, setBusyRefundId] = useState<string | null>(null);
  const [actionStepLabel, setActionStepLabel] = useState<string | null>(null);
  const [refundActionError, setRefundActionError] = useState<string | null>(null);
  const [refundActionSuccess, setRefundActionSuccess] = useState<string | null>(null);
  const [cancelTarget, setCancelTarget] = useState<Refund | null>(null);
  const [refundSignatures, setRefundSignatures] = useState<Record<string, string>>({});

  const loadData = useCallback(async () => {
    if (!sessionToken || !settlementId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [allSettlements, refundableData, refundList] = await Promise.all([
        listSettlements(sessionToken, {
          merchantId: activeMerchant?.id,
          limit: 100,
          offset: 0,
        }),
        getSettlementRefundable(sessionToken, settlementId),
        listSettlementRefunds(sessionToken, settlementId),
      ]);

      const found = allSettlements.find((s) => s.id === settlementId) ?? null;
      setSettlement(found);
      setRefundable(refundableData);
      setRefunds(refundList);
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'SESSION_EXPIRED' || err.code === 'ACCOUNT_INACTIVE')) {
        return;
      }
      setError(getFriendlyErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [activeMerchant?.id, sessionToken, settlementId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const inFlightIdsKey = useMemo(
    () =>
      refunds
        .filter((r) => IN_FLIGHT_REFUND_STATUSES.has(r.status))
        .map((r) => `${r.id}:${r.status}`)
        .join(','),
    [refunds],
  );

  // Poll in-flight refunds until they leave the in-flight state.
  //
  // Previous implementation used a single `setTimeout` per effect invocation.
  // Because the effect depends on `inFlightIdsKey` (a join of `id:status`),
  // it only re-ran when a refund's status actually changed. But the first
  // poll always returns the same status — a `submitted` transaction stays
  // `submitted` for 15-30s while the chain finalizes — so the effect never
  // re-ran and polling stopped after exactly one iteration. Users saw
  // "Confirming on-chain…" forever.
  //
  // Fixed by self-scheduling inside the poll function. The loop continues
  // until the fresh response shows no in-flight refunds remain, or the
  // component unmounts.
  useEffect(() => {
    if (!sessionToken || !inFlightIdsKey) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      if (cancelled) return;

      const inFlightIds = inFlightIdsKey
        .split(',')
        .map((s) => s.split(':')[0])
        .filter((id): id is string => Boolean(id));
      if (inFlightIds.length === 0) return;

      try {
        const updatedList = await Promise.all(
          inFlightIds.map((id) =>
            getRefundStatus(sessionToken, id).catch(() => null),
          ),
        );
        if (cancelled) return;

        setRefunds((prev) =>
          prev.map((item) => {
            const u = updatedList.find((x) => x && x.id === item.id);
            return u ?? item;
          }),
        );

        // Reserved USDC changes as refunds finalize — keep it fresh.
        if (settlementId) {
          const freshRef = await getSettlementRefundable(sessionToken, settlementId).catch(
            () => null,
          );
          if (freshRef && !cancelled) setRefundable(freshRef);
        }

        // Keep polling while at least one refund is still in-flight.
        const stillInFlight = updatedList.filter(
          (u): u is Refund => Boolean(u) && IN_FLIGHT_REFUND_STATUSES.has(u!.status),
        );
        if (!cancelled && stillInFlight.length > 0) {
          const hasRecon = stillInFlight.some((u) => u.status === 'pending_reconciliation');
          timer = setTimeout(poll, hasRecon ? 10000 : 3500);
        }
      } catch {
        if (!cancelled) timer = setTimeout(poll, 6000);
      }
    };

    // First poll: wait the normal interval (state is fresh from the action
    // that triggered the in-flight transition).
    const initiallyHasRecon = inFlightIdsKey.includes(':pending_reconciliation');
    timer = setTimeout(poll, initiallyHasRecon ? 10000 : 3500);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [inFlightIdsKey, sessionToken, settlementId]);

  const parsedRefundAmount = useMemo(() => {
    if (!amountInput.trim()) return null;
    return parseHumanAmountToRaw(amountInput, 6);
  }, [amountInput]);

  const amountExceedsAvailable = useMemo(() => {
    if (!parsedRefundAmount || !parsedRefundAmount.ok || !refundable) return false;
    return BigInt(parsedRefundAmount.raw) > BigInt(refundable.available);
  }, [parsedRefundAmount, refundable]);

  const isSelfRefund = useMemo(() => {
    if (!settlement || !destinationWallet.trim()) return false;
    return destinationWallet.trim() === settlement.merchantWallet;
  }, [destinationWallet, settlement]);

  const canCreateRefund =
    Boolean(refundable && BigInt(refundable.available) > BigInt(0)) &&
    isValidSolanaAddress(destinationWallet) &&
    !isSelfRefund &&
    Boolean(parsedRefundAmount && parsedRefundAmount.ok) &&
    !amountExceedsAvailable;

  const handleCreateRefund = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionToken || !settlementId || !parsedRefundAmount || !parsedRefundAmount.ok) return;

    setCreatingRefund(true);
    setCreateError(null);
    setRefundActionSuccess(null);

    try {
      await createRefund(sessionToken, settlementId, {
        destinationWallet: destinationWallet.trim(),
        amountRaw: parsedRefundAmount.raw,
      });
      setDestinationWallet('');
      setAmountInput('');
      setShowCreateForm(false);
      setRefundActionSuccess('Refund created. Authorize with your wallet to send it.');
      await loadData();
    } catch (err) {
      setCreateError(getFriendlyErrorMessage(err));
    } finally {
      setCreatingRefund(false);
    }
  };

  const handleAuthorizeRefund = async (refund: Refund) => {
    if (!sessionToken) return;
    setRefundActionError(null);
    setRefundActionSuccess(null);

    if (!connected || !publicKey) {
      setWalletPickerOpen(true);
      return;
    }
    if (!signMessage) {
      setRefundActionError('Connected wallet does not support message signing.');
      return;
    }

    setBusyRefundId(refund.id);
    setActionStepLabel('Loading authorization…');

    try {
      const msgRes = await getRefundMessage(sessionToken, refund.id);
      if (publicKey.toBase58() !== msgRes.merchantWallet) {
        setRefundActionError(
          `Switch your wallet to ${msgRes.merchantWallet.slice(0, 4)}…${msgRes.merchantWallet.slice(-4)} to authorize.`,
        );
        return;
      }

      setActionStepLabel('Sign in wallet…');
      let sigBase58: string;
      try {
        sigBase58 = await signExactUtf8Message(msgRes.message, signMessage);
      } catch (walletErr) {
        setRefundActionError(
          isWalletRejectionError(walletErr)
            ? 'Signature rejected. Try again.'
            : 'Wallet failed to sign.',
        );
        return;
      }

      setActionStepLabel('Verifying…');
      const authorized = await authorizeRefund(sessionToken, refund.id, sigBase58);
      setRefunds((prev) => prev.map((r) => (r.id === refund.id ? { ...r, ...authorized } : r)));
      setRefundActionSuccess('Authorized. Now sign the transaction to send USDC.');
    } catch (err) {
      setRefundActionError(getFriendlyErrorMessage(err));
      await loadData();
    } finally {
      setBusyRefundId(null);
      setActionStepLabel(null);
    }
  };

  const handleExecuteRefundTx = async (refund: Refund) => {
    if (!sessionToken) return;
    setRefundActionError(null);
    setRefundActionSuccess(null);

    if (!connected || !publicKey) {
      setWalletPickerOpen(true);
      return;
    }
    if (!signTransaction) {
      setRefundActionError('Connected wallet does not support transaction signing.');
      return;
    }

    if (!settlement) {
      setRefundActionError('Settlement data not loaded. Refresh the page and try again.');
      return;
    }
    if (publicKey.toBase58() !== settlement.merchantWallet) {
      setRefundActionError(
        `Switch your wallet to ${settlement.merchantWallet.slice(0, 4)}…${settlement.merchantWallet.slice(-4)} to sign.`,
      );
      return;
    }

    setBusyRefundId(refund.id);
    setActionStepLabel('Preparing transaction…');

    try {
      const prepared = await prepareRefund(sessionToken, refund.id);

      setActionStepLabel('Sign in wallet…');
      let signedBase64: string;
      try {
        signedBase64 = await signPreparedVersionedTransaction(
          prepared.messageBase64,
          signTransaction,
        );
      } catch (walletErr) {
        setRefundActionError(
          isWalletRejectionError(walletErr)
            ? 'Signature rejected. Try again.'
            : 'Wallet failed to sign.',
        );
        return;
      }

      setActionStepLabel('Submitting…');
      const submitted = await submitRefund(sessionToken, refund.id, signedBase64);
      setRefundSignatures((prev) => ({ ...prev, [refund.id]: submitted.signature }));
      setRefundActionSuccess('Sent. Confirming on-chain…');
      await loadData();
    } catch (err) {
      setRefundActionError(getFriendlyErrorMessage(err));
      await loadData();
    } finally {
      setBusyRefundId(null);
      setActionStepLabel(null);
    }
  };

  const handleConfirmCancelRefund = async () => {
    if (!sessionToken || !cancelTarget) return;
    const target = cancelTarget;
    setBusyRefundId(target.id);
    setRefundActionError(null);
    setRefundActionSuccess(null);

    try {
      await cancelRefund(sessionToken, target.id);
      setCancelTarget(null);
      setRefundActionSuccess('Refund cancelled.');
      await loadData();
    } catch (err) {
      setCancelTarget(null);
      if (err instanceof ApiError && err.code === 'REFUND_RACE') {
        setRefundActionError('Refund was modified elsewhere. Refreshing…');
      } else {
        setRefundActionError(getFriendlyErrorMessage(err));
      }
      await loadData();
    } finally {
      setBusyRefundId(null);
    }
  };

  const availableBigInt = refundable ? BigInt(refundable.available) : BigInt(0);

  return (
    <MerchantShell>
      <div className="space-y-6 pt-6 sm:pt-12">
        <Link
          href="/settlements"
          className="inline-flex items-center gap-2 text-sm font-medium text-[#5C5C66] hover:text-[#121214] transition-colors"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>Back to settlements</span>
        </Link>

        {loading ? (
          <div className="space-y-4">
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : error ? (
          <InlineAlert
            tone="error"
            message={error}
            action={
              <button
                type="button"
                onClick={() => void loadData()}
                className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-semibold text-red-900 hover:bg-red-50"
              >
                Retry
              </button>
            }
          />
        ) : (
          <div className="grid gap-5 lg:grid-cols-12">
            {/* ============================================
                LEFT — Settlement summary + create refund
                ============================================ */}
            <div className="lg:col-span-5 space-y-4">
              {/* Hero — amount + status only */}
              <section className="rounded-2xl border border-[#E6E3DE] bg-white p-6">
                <div className="flex items-start justify-between gap-3">
                  <p className="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF]">
                    Settlement
                  </p>
                  {settlement && <StatusBadge status={settlement.status} />}
                </div>
                <p className="mt-3 font-mono text-4xl font-semibold tabular-nums tracking-tight text-[#121214]">
                  {settlement ? formatUsdcRaw(settlement.amountRaw) : '0.00'}
                  <span className="ml-2 text-lg font-normal text-[#9CA3AF]">USDC</span>
                </p>

                <div className="mt-6 flex items-end justify-between gap-4 border-t border-[#E6E3DE] pt-4">
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF]">
                      Available to refund
                    </p>
                    <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-[#16A34A]">
                      {formatUsdcRaw(availableBigInt.toString())}
                      <span className="ml-1 text-sm font-normal">USDC</span>
                    </p>
                  </div>
                  {availableBigInt > 0n && !showCreateForm && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowCreateForm(true);
                        setCreateError(null);
                      }}
                      className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-[#7C3AED] px-4 py-2 text-xs font-semibold text-white hover:bg-[#6D28D9] transition-colors"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Create refund</span>
                    </button>
                  )}
                </div>
              </section>

              {/* Everything else hidden behind details */}
              {settlement && (
                <details className="group rounded-2xl border border-[#E6E3DE] bg-white">
                  <summary className="flex cursor-pointer list-none items-center justify-between px-6 py-4 text-sm font-medium text-[#5C5C66] hover:text-[#121214]">
                    <span>Details</span>
                    <ChevronDown
                      className="h-4 w-4 transition-transform group-open:rotate-180"
                      aria-hidden="true"
                    />
                  </summary>
                  <div className="space-y-3 border-t border-[#E6E3DE] px-6 py-5 text-sm">
                    {refundable && (
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-[#9CA3AF]">Reserved in-flight</span>
                        <span className="font-mono text-xs text-[#121214]">
                          {formatUsdcRaw(refundable.reserved)} USDC
                        </span>
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[#9CA3AF]">Wallet</span>
                      <AddressDisplay value={settlement.merchantWallet} explorerLink />
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[#9CA3AF]">Invoice</span>
                      <Link
                        href={`/invoices/${settlement.invoiceId}`}
                        className="font-mono text-xs text-[#7C3AED] hover:underline"
                      >
                        {settlement.invoiceId.slice(0, 8)}
                      </Link>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[#9CA3AF]">Verified</span>
                      <span className="text-xs text-[#121214]">
                        {formatAbsoluteTime(settlement.verifiedAt)}
                      </span>
                    </div>
                  </div>
                </details>
              )}

              {/* Create refund form — hidden until button clicked */}
              {showCreateForm && (
                <section className="rounded-2xl border border-[#E6E3DE] bg-white p-6 space-y-4">
                  <div className="flex items-center justify-between gap-3">
                    <h2 className="font-serif text-lg font-semibold text-[#121214]">
                      New refund
                    </h2>
                    <button
                      type="button"
                      onClick={() => {
                        setShowCreateForm(false);
                        setDestinationWallet('');
                        setAmountInput('');
                        setCreateError(null);
                      }}
                      className="text-xs text-[#5C5C66] hover:text-[#121214]"
                    >
                      Cancel
                    </button>
                  </div>

                  {createError && <InlineAlert tone="error" message={createError} />}

                  <form onSubmit={(e) => void handleCreateRefund(e)} className="space-y-3">
                    <div>
                      <label
                        htmlFor="refund-destination"
                        className="block text-xs font-semibold uppercase tracking-wider text-[#5C5C66]"
                      >
                        Send to
                      </label>
                      <input
                        id="refund-destination"
                        type="text"
                        value={destinationWallet}
                        onChange={(e) => {
                          setDestinationWallet(e.target.value);
                          setCreateError(null);
                        }}
                        placeholder="Customer wallet address"
                        className="mt-1.5 w-full min-h-[44px] rounded-xl border border-[#E6E3DE] bg-white px-3.5 py-2.5 font-mono text-xs text-[#121214] placeholder:font-sans placeholder:text-[#9CA3AF]"
                      />
                      {destinationWallet.trim() && !isValidSolanaAddress(destinationWallet) && (
                        <p className="mt-1 text-xs text-red-600" aria-live="polite">
                          Not a valid Solana address.
                        </p>
                      )}
                      {isSelfRefund && (
                        <p className="mt-1 text-xs text-red-600" aria-live="polite">
                          Can&apos;t send to your own settlement wallet.
                        </p>
                      )}
                    </div>

                    <div>
                      <label
                        htmlFor="refund-amount"
                        className="block text-xs font-semibold uppercase tracking-wider text-[#5C5C66]"
                      >
                        Amount (USDC)
                      </label>
                      <input
                        id="refund-amount"
                        type="text"
                        inputMode="decimal"
                        value={amountInput}
                        onChange={(e) => {
                          setAmountInput(e.target.value);
                          setCreateError(null);
                        }}
                        placeholder="10.00"
                        className="mt-1.5 w-full min-h-[44px] rounded-xl border border-[#E6E3DE] bg-white px-3.5 py-2.5 font-mono text-sm tabular-nums text-[#121214] placeholder:text-[#9CA3AF]"
                      />
                      {parsedRefundAmount && !parsedRefundAmount.ok && (
                        <p className="mt-1 text-xs text-red-600" aria-live="polite">
                          {parsedRefundAmount.error}
                        </p>
                      )}
                      {amountExceedsAvailable && refundable && (
                        <p className="mt-1 text-xs text-red-600" aria-live="polite">
                          Exceeds available ({formatUsdcRaw(refundable.available)} USDC).
                        </p>
                      )}
                    </div>

                    <button
                      type="submit"
                      disabled={creatingRefund || !canCreateRefund}
                      className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[#7C3AED] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-50 transition-colors"
                    >
                      {creatingRefund && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                      <span>{creatingRefund ? 'Creating…' : 'Create refund'}</span>
                    </button>
                  </form>
                </section>
              )}
            </div>

            {/* ============================================
                RIGHT — Refunds list, each row expandable
                ============================================ */}
            <div className="lg:col-span-7 space-y-3">
              {refundActionError && <InlineAlert tone="error" message={refundActionError} />}
              {refundActionSuccess && <InlineAlert tone="success" message={refundActionSuccess} />}

              <section className="rounded-2xl border border-[#E6E3DE] bg-white">
                <div className="flex items-center justify-between gap-3 border-b border-[#E6E3DE] px-6 py-4">
                  <h2 className="font-serif text-xl font-semibold text-[#121214]">
                    Refunds
                  </h2>
                  <span className="text-xs text-[#9CA3AF]">
                    {refunds.length === 0 ? 'none' : `${refunds.length} total`}
                  </span>
                </div>

                {refunds.length === 0 ? (
                  <p className="px-6 py-12 text-center text-sm text-[#5C5C66]">
                    No refunds on this settlement.
                  </p>
                ) : (
                  <div className="divide-y divide-[#E6E3DE]">
                    {refunds.map((ref) => {
                      const isBusy = busyRefundId === ref.id;
                      const canAuthorize = ref.status === 'pending';
                      const canPrepareSubmit = ref.status === 'authorized';
                      const canCancel = ref.status === 'pending' || ref.status === 'authorized';
                      const txSig = refundSignatures[ref.id];

                      return (
                        <details key={ref.id} className="group">
                          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-6 py-4 hover:bg-[#FAF9F7] transition-colors">
                            <div className="flex min-w-0 items-center gap-3">
                              <span className="font-mono text-base font-semibold tabular-nums text-[#121214]">
                                {formatUsdcRaw(ref.amountRaw)}
                              </span>
                              <span className="text-xs text-[#9CA3AF]">USDC</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <StatusBadge status={ref.status} />
                              <ChevronDown
                                className="h-4 w-4 text-[#9CA3AF] transition-transform group-open:rotate-180"
                                aria-hidden="true"
                              />
                            </div>
                          </summary>

                          <div className="space-y-2 border-t border-[#E6E3DE] bg-[#FAF9F7]/50 px-6 py-4 text-xs">
                            <div className="flex items-center justify-between gap-3">
                              <span className="text-[#9CA3AF]">Sent to</span>
                              <AddressDisplay value={ref.destinationWallet} explorerLink />
                            </div>
                            <div className="flex items-center justify-between gap-3">
                              <span className="text-[#9CA3AF]">Created</span>
                              <span className="text-[#121214]">{formatRelativeTime(ref.createdAt)}</span>
                            </div>
                            {ref.completedAt && (
                              <div className="flex items-center justify-between gap-3">
                                <span className="text-[#9CA3AF]">Completed</span>
                                <span className="text-[#121214]">{formatAbsoluteTime(ref.completedAt)}</span>
                              </div>
                            )}
                            {txSig && (
                              <div className="flex items-center justify-between gap-3">
                                <span className="text-[#9CA3AF]">Transaction</span>
                                <AddressDisplay value={txSig} type="tx" explorerLink />
                              </div>
                            )}

                            {isBusy && actionStepLabel && (
                              <div className="flex items-center gap-2 pt-1 font-medium text-[#7C3AED]">
                                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                                <span>{actionStepLabel}</span>
                              </div>
                            )}

                            {!isBusy && IN_FLIGHT_REFUND_STATUSES.has(ref.status) && (
                              <div className="flex items-center gap-2 pt-1 text-amber-700">
                                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                                <span>
                                  {ref.status === 'pending_reconciliation'
                                    ? 'Reconciling on-chain status…'
                                    : 'Confirming on-chain…'}
                                </span>
                              </div>
                            )}

                            {(canAuthorize || canPrepareSubmit || canCancel) && (
                              <div className="flex flex-wrap items-center gap-2 pt-2">
                                {canAuthorize && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      void handleAuthorizeRefund(ref);
                                    }}
                                    className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg bg-[#7C3AED] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-50 transition-colors"
                                  >
                                    {connected ? (
                                      <PenLine className="h-3 w-3" aria-hidden="true" />
                                    ) : (
                                      <Wallet className="h-3 w-3" aria-hidden="true" />
                                    )}
                                    <span>{connected ? 'Authorize' : 'Connect wallet'}</span>
                                  </button>
                                )}

                                {canPrepareSubmit && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      void handleExecuteRefundTx(ref);
                                    }}
                                    className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg bg-[#7C3AED] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-50 transition-colors"
                                  >
                                    <Send className="h-3 w-3" aria-hidden="true" />
                                    <span>Sign &amp; send</span>
                                  </button>
                                )}

                                {canCancel && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      setCancelTarget(ref);
                                    }}
                                    className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-[#E6E3DE] bg-white px-3 py-1.5 text-xs font-medium text-[#5C5C66] hover:bg-[#F4F2EE] disabled:opacity-45 transition-colors"
                                  >
                                    <Ban className="h-3 w-3" aria-hidden="true" />
                                    <span>Cancel</span>
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        </details>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          </div>
        )}

        <ConfirmModal
          open={Boolean(cancelTarget)}
          title="Cancel this refund?"
          description="Releases the reserved USDC immediately so you can create a new refund."
          confirmLabel="Cancel refund"
          destructive
          isBusy={Boolean(cancelTarget && busyRefundId === cancelTarget.id)}
          onConfirm={() => void handleConfirmCancelRefund()}
          onCancel={() => setCancelTarget(null)}
        />

        <WalletPickerModal open={walletPickerOpen} onClose={() => setWalletPickerOpen(false)} />
      </div>
    </MerchantShell>
  );
}
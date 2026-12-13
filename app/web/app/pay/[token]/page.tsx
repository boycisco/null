'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import { useWallet } from '@solana/wallet-adapter-react';
import { motion, AnimatePresence } from 'motion/react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Wallet,
  XCircle,
} from 'lucide-react';
import {
  createAttempt,
  createQuote,
  getCheckout,
  pollAttempt,
  prepareAttempt,
  submitAttempt,
} from '@/lib/api/endpoints';
import { ApiError, getFriendlyErrorMessage } from '@/lib/api/client';
import type {
  AttemptPollResponse,
  CheckoutPayload,
  PaymentAttempt,
  PaymentToken,
  Quote,
} from '@/lib/api/types';
import {
  formatAbsoluteTime,
  formatRawAmount,
  formatUsdcRaw,
} from '@/lib/utils/amounts';
import { getSolscanTxUrl } from '@/lib/config/env';
import {
  isWalletRejectionError,
  signPreparedVersionedTransaction,
} from '@/lib/solana/transactions';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import {
  AddressDisplay,
  CopyButton,
  InlineAlert,
  Skeleton,
} from '@/components/ui/Primitives';
import { WalletControls } from '@/components/wallet/WalletControls';
import { WalletPickerModal } from '@/components/wallet/WalletPickerModal';
import { cn } from '@/lib/utils';

type CheckoutStep =
  | 'loading'
  | 'unavailable'
  | 'already_paid'
  | 'select_token'
  | 'confirm_quote'
  | 'signing'
  | 'polling'
  | 'terminal';

const TERMINAL_ATTEMPT_STATUSES = new Set([
  'succeeded',
  'underpaid',
  'failed',
  'expired',
  'rejected',
  'customer_rejected',
]);

const easeOutExpo: [number, number, number, number] = [0.22, 1, 0.36, 1];

export default function CustomerCheckoutPage() {
  const params = useParams<{ token: string }>();
  const token = params?.token;
  const isOnline = useOnlineStatus();
  const { connected, publicKey, signTransaction } = useWallet();
  const [walletPickerOpen, setWalletPickerOpen] = useState(false);

  const [step, setStep] = useState<CheckoutStep>('loading');
  const [checkout, setCheckout] = useState<CheckoutPayload | null>(null);
  const [unavailableState, setUnavailableState] = useState<{
    kind: 'not_found' | 'expired' | 'cancelled' | 'error';
    message: string;
  } | null>(null);

  const [selectedTokenId, setSelectedTokenId] = useState<string | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteBanner, setQuoteBanner] = useState<string | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);

  // Ephemeral attempt state — stored strictly in component memory, never localStorage
  const [attempt, setAttempt] = useState<PaymentAttempt | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [preparedMessageBase64, setPreparedMessageBase64] = useState<string | null>(null);

  const [signingPhase, setSigningPhase] = useState<'attempt' | 'prepare' | 'wallet' | 'submit'>('attempt');
  const [signingError, setSigningError] = useState<string | null>(null);
  const [submittedSignature, setSubmittedSignature] = useState<string | null>(null);

  const [pollData, setPollData] = useState<AttemptPollResponse | null>(null);
  const [pollWarning, setPollWarning] = useState<string | null>(null);

  // Countdown state for 60s quote TTL
  const [secondsLeft, setSecondsLeft] = useState<number>(60);
  const [announcedBucket, setAnnouncedBucket] = useState<string>('');

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const enabledTokens = useMemo(() => {
    if (!checkout) return [];
    return checkout.availableTokens.filter((t) => t.isEnabled);
  }, [checkout]);

  const selectedToken: PaymentToken | null = useMemo(() => {
    if (!enabledTokens.length) return null;
    return enabledTokens.find((t) => t.id === selectedTokenId) ?? enabledTokens[0];
  }, [enabledTokens, selectedTokenId]);

  const loadCheckout = useCallback(async () => {
    if (!token) return;
    setStep('loading');
    setUnavailableState(null);
    setQuoteError(null);
    setSigningError(null);

    try {
      const payload = await getCheckout(token);
      if (!isMountedRef.current) return;
      setCheckout(payload);

      const enabled = payload.availableTokens.filter((t) => t.isEnabled);
      if (enabled.length > 0) {
        const usdc = enabled.find((t) => t.symbol.toUpperCase() === 'USDC');
        setSelectedTokenId((prev) =>
          prev && enabled.some((t) => t.id === prev) ? prev : (usdc?.id ?? enabled[0].id),
        );
      }

      if (payload.status === 'paid') {
        setStep('already_paid');
      } else if (payload.isExpired || payload.status === 'expired') {
        setUnavailableState({
          kind: 'expired',
          message: 'This invoice has expired and can no longer be paid.',
        });
        setStep('unavailable');
      } else if (payload.status === 'cancelled') {
        setUnavailableState({
          kind: 'cancelled',
          message: 'This invoice was cancelled by the merchant.',
        });
        setStep('unavailable');
      } else {
        setStep('select_token');
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      if (err instanceof ApiError) {
        if (err.status === 404 || err.code === 'NOT_FOUND') {
          setUnavailableState({ kind: 'not_found', message: 'This payment link is no longer valid.' });
        } else if (err.status === 410 || err.code === 'INVOICE_EXPIRED') {
          setUnavailableState({ kind: 'expired', message: 'This invoice has expired.' });
        } else {
          setUnavailableState({ kind: 'error', message: getFriendlyErrorMessage(err) });
        }
      } else {
        setUnavailableState({ kind: 'error', message: getFriendlyErrorMessage(err) });
      }
      setStep('unavailable');
    }
  }, [token]);

  useEffect(() => {
    void loadCheckout();
  }, [loadCheckout]);

  // Quote countdown timer + 15-second screen-reader announcement
  useEffect(() => {
    if (step !== 'confirm_quote' || !quote) return;

    const updateTimer = () => {
      const diff = Math.max(0, Math.ceil((Date.parse(quote.expiresAt) - Date.now()) / 1000));
      setSecondsLeft(diff);

      if (diff === 60 || diff === 45 || diff === 30 || diff === 15 || diff === 0) {
        setAnnouncedBucket(
          diff === 0
            ? 'Quote expired. Request a new quote to continue.'
            : `Quote expires in ${diff} seconds.`,
        );
      }
    };

    updateTimer();
    const interval = setInterval(updateTimer, 1000);
    return () => clearInterval(interval);
  }, [quote, step]);

  const resetToTokenSelection = useCallback(() => {
    setQuote(null);
    setAttempt(null);
    setAccessToken(null);
    setPreparedMessageBase64(null);
    setSubmittedSignature(null);
    setPollData(null);
    setPollWarning(null);
    setSigningError(null);
    setQuoteError(null);
    setQuoteBanner(null);
    void loadCheckout();
  }, [loadCheckout]);

  const requestQuote = useCallback(
    async (retryCount = 0) => {
      if (!token || !selectedToken) return;
      setQuoting(true);
      setQuoteError(null);
      if (retryCount === 0) setQuoteBanner(null);

      try {
        const nextQuote = await createQuote(token, selectedToken.id);
        if (!isMountedRef.current) return;
        setQuote(nextQuote);
        setQuoteBanner(null);
        setAttempt(null);
        setAccessToken(null);
        setPreparedMessageBase64(null);
        setSigningError(null);
        setStep('confirm_quote');
      } catch (err) {
        if (!isMountedRef.current) return;
        if (err instanceof ApiError && err.code === 'PRICE_MOVED' && retryCount < 2) {
          setQuoteBanner('Market rate updated — refreshing quote…');
          setTimeout(() => {
            if (isMountedRef.current) {
              void requestQuote(retryCount + 1);
            }
          }, 500);
          return;
        }
        if (err instanceof ApiError && err.code === 'INVOICE_PAID') {
          await loadCheckout();
          return;
        }
        setQuoteBanner(null);
        setQuoteError(getFriendlyErrorMessage(err));
      } finally {
        if (isMountedRef.current) setQuoting(false);
      }
    },
    [loadCheckout, selectedToken, token],
  );

  const handleConfirmAndPay = async () => {
    if (!token || !quote) return;

    if (!connected || !publicKey) {
      setWalletPickerOpen(true);
      return;
    }

    if (!signTransaction) {
      setSigningError('Connected wallet does not support transaction signing.');
      return;
    }

    if (secondsLeft <= 0) {
      setQuoteError('This quote has expired. Request a new quote to continue.');
      return;
    }

    setStep('signing');
    setSigningError(null);

    try {
      let currentAttempt = attempt;
      let currentAccessToken = accessToken;

      if (!currentAttempt || !currentAccessToken) {
        setSigningPhase('attempt');
        const created = await createAttempt(token, quote.id, publicKey.toBase58());
        currentAttempt = created.attempt;
        currentAccessToken = created.accessToken;
        setAttempt(created.attempt);
        setAccessToken(created.accessToken);
      }

      let messageToSign = preparedMessageBase64;
      if (!messageToSign) {
        setSigningPhase('prepare');
        const prepared = await prepareAttempt(token, currentAttempt.id, currentAccessToken);
        messageToSign = prepared.messageBase64;
        setPreparedMessageBase64(prepared.messageBase64);
      }

      setSigningPhase('wallet');
      let signedBase64: string;
      try {
        signedBase64 = await signPreparedVersionedTransaction(messageToSign, signTransaction);
      } catch (walletErr) {
        if (isWalletRejectionError(walletErr)) {
          setSigningError('Transaction approval was rejected in your wallet. You can retry signing without losing this attempt.');
        } else {
          setSigningError(walletErr instanceof Error ? walletErr.message : 'Wallet disconnected or failed to sign. Reconnect and retry.');
        }
        return;
      }

      setSigningPhase('submit');
      const submitted = await submitAttempt(token, currentAttempt.id, currentAccessToken, signedBase64);

      setSubmittedSignature(submitted.signature);
      // Do NOT show success here even if broadcast === true! Transition to polling.
      setStep('polling');
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'MESSAGE_HASH_MISMATCH') {
          setPreparedMessageBase64(null);
        }
        if (['QUOTE_EXPIRED', 'QUOTE_NOT_ACTIVE', 'QUOTE_ALREADY_CONSUMED', 'ATTEMPT_EXPIRED', 'ATTEMPT_TOKEN_MISMATCH'].includes(err.code)) {
          setAttempt(null);
          setAccessToken(null);
          setPreparedMessageBase64(null);
          setQuoteError(getFriendlyErrorMessage(err));
          setStep('confirm_quote');
          return;
        }
        if (['INVOICE_EXPIRED', 'INVOICE_NOT_PAYABLE'].includes(err.code)) {
          await loadCheckout();
          return;
        }
      }
      setSigningError(getFriendlyErrorMessage(err));
    }
  };

  useEffect(() => {
    if (step !== 'polling' || !token || !attempt?.id || !accessToken) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const runPoll = async () => {
      if (cancelled) return;
      try {
        const res = await pollAttempt(token, attempt.id, accessToken);
        if (cancelled || !isMountedRef.current) return;

        setPollData(res);
        setPollWarning(null);

        if (TERMINAL_ATTEMPT_STATUSES.has(res.attempt.status) || res.invoice.status === 'paid') {
          setStep('terminal');
          return;
        }

        const nextDelay = res.attempt.status === 'pending_reconciliation' ? 12000 : 3500;
        timer = setTimeout(() => void runPoll(), nextDelay);
      } catch (err) {
        if (cancelled || !isMountedRef.current) return;
        if (err instanceof ApiError && (err.code === 'ATTEMPT_TOKEN_MISMATCH' || err.code === 'NOT_FOUND')) {
          setSigningError(getFriendlyErrorMessage(err));
          setStep('terminal');
          return;
        }
        setPollWarning('Checking confirmation status… network response is slower than usual.');
        timer = setTimeout(() => void runPoll(), 6000);
      }
    };

    void runPoll();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [accessToken, attempt?.id, step, token]);

  const outstandingUsdcDisplay = checkout ? formatUsdcRaw(checkout.outstandingTargetRaw) : '0.00';
  const isPartialInvoice = checkout && checkout.status === 'partially_paid' && BigInt(checkout.outstandingTargetRaw) < BigInt(checkout.settlementTargetRaw);

  const isActiveFlow = ['select_token', 'confirm_quote', 'signing', 'polling'].includes(step);

  return (
    <div className="relative min-h-screen lg:h-[100dvh] lg:overflow-hidden bg-[#FAF9F7] text-[#121214] flex flex-col font-sans selection:bg-[#EDE9FE] selection:text-[#7C3AED]">
      
      {/* Floating Elements (No Header) */}
      <div className="fixed inset-x-0 top-0 z-50 pointer-events-none p-5 sm:p-8">
        <div className="mx-auto flex max-w-6xl items-center justify-end">
          <div className="pointer-events-auto">
            <WalletControls variant="checkout" />
          </div>
        </div>
      </div>

      {/* Main Content */}
      <main className="flex-1 w-full max-w-5xl mx-auto px-5 pt-28 pb-12 sm:px-8 sm:pt-32 lg:flex lg:flex-col lg:justify-center lg:pt-0 lg:pb-0">
        <AnimatePresence mode="wait">
          
          {/* Terminal / Unavailable / Already Paid states (Centered max-w-lg) */}
          {!isActiveFlow && (
            <motion.div
              key={`state-${step}`}
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.4, ease: easeOutExpo }}
              className="mx-auto w-full max-w-lg"
            >
              {step === 'loading' && (
                <div className="rounded-3xl border border-[#E6E3DE] bg-white p-8 shadow-sm space-y-6">
                  <div className="flex items-center gap-3">
                    <Skeleton className="h-12 w-12 rounded-full" />
                    <div className="space-y-2">
                      <Skeleton className="h-4 w-32" />
                      <Skeleton className="h-3 w-24" />
                    </div>
                  </div>
                  <div className="space-y-3">
                    <Skeleton className="h-14 w-48" />
                    <Skeleton className="h-4 w-full" />
                  </div>
                  <Skeleton className="h-14 w-full rounded-2xl" />
                </div>
              )}

              {step === 'unavailable' && unavailableState && (
                <div className="rounded-3xl border border-[#E6E3DE] bg-white p-8 text-center shadow-sm">
                  <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-[#F4F2EE] text-[#5C5C66]">
                    {unavailableState.kind === 'error' ? <AlertCircle className="h-7 w-7 text-red-600" /> : <Clock className="h-7 w-7" />}
                  </div>
                  <h1 className="mt-6 font-serif text-3xl font-semibold text-[#121214]">
                    {unavailableState.kind === 'expired' ? 'Invoice expired' : unavailableState.kind === 'cancelled' ? 'Invoice cancelled' : unavailableState.kind === 'not_found' ? 'Link no longer valid' : 'Unable to load checkout'}
                  </h1>
                  <p className="mt-3 text-sm text-[#5C5C66] leading-relaxed">{unavailableState.message}</p>
                  {unavailableState.kind === 'error' && (
                    <button type="button" onClick={() => void loadCheckout()} className="mt-8 inline-flex min-h-[52px] items-center justify-center gap-2 rounded-2xl bg-[#121214] px-6 py-3.5 text-sm font-medium text-white hover:bg-[#27272A] transition-all">
                      <RefreshCw className="h-4 w-4" /> Retry
                    </button>
                  )}
                </div>
              )}

              {step === 'already_paid' && checkout && (
                <div className="rounded-3xl border border-emerald-200 bg-white p-8 text-center shadow-sm">
                  <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-emerald-50 text-[#16A34A]">
                    <CheckCircle2 className="h-8 w-8" />
                  </div>
                  <p className="mt-6 text-[11px] font-semibold uppercase tracking-[0.15em] text-emerald-700">Paid</p>
                  <h1 className="mt-1 font-serif text-5xl font-semibold tracking-tight text-[#121214]">
                    {checkout.currencySymbol}{checkout.amountDisplay}
                  </h1>
                  {checkout.description && <p className="mt-2 text-sm text-[#5C5C66]">{checkout.description}</p>}
                  <p className="mt-6 text-sm text-[#5C5C66] leading-relaxed">
                    This invoice to <strong className="text-[#121214]">{checkout.merchantName}</strong> has already been settled in full ({checkout.settlementTargetDisplay} USDC).
                  </p>
                </div>
              )}

              {step === 'terminal' && checkout && (
                <div className="rounded-3xl border border-[#E6E3DE] bg-white p-8 sm:p-10 shadow-sm text-center">
                  {pollData?.attempt.status === 'succeeded' || pollData?.invoice.status === 'paid' ? (
                    <>
                      <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-emerald-50 text-[#16A34A]">
                        <CheckCircle2 className="h-8 w-8" />
                      </div>
                      <p className="mt-6 text-[11px] font-semibold uppercase tracking-[0.15em] text-[#16A34A]">Payment received</p>
                      <h1 className="mt-1 font-serif text-5xl font-semibold tracking-tight text-[#121214] tabular-nums">
                        {checkout.currencySymbol}{checkout.amountDisplay}
                      </h1>
                      <p className="mt-2 text-sm text-[#5C5C66]">Settled to {checkout.merchantName}</p>

                      <dl className="mt-8 divide-y divide-[#E6E3DE] rounded-2xl border border-[#E6E3DE] bg-[#FAF9F7] px-5 text-sm text-left">
                        {pollData?.settlement && (
                          <>
                            <div className="flex items-center justify-between py-4 gap-4">
                              <dt className="text-[#5C5C66]">Settled USDC</dt>
                              <dd className="font-mono font-semibold tabular-nums text-[#121214]">{formatUsdcRaw(pollData.settlement.amountRaw)} USDC</dd>
                            </div>
                            {BigInt(pollData.settlement.surplusRaw) > BigInt(0) && (
                              <div className="flex items-center justify-between py-4 gap-4">
                                <dt className="text-[#5C5C66]">Surplus recorded</dt>
                                <dd className="font-mono text-xs tabular-nums text-[#121214]">{formatUsdcRaw(pollData.settlement.surplusRaw)} USDC</dd>
                              </div>
                            )}
                            <div className="flex items-center justify-between py-4 gap-4">
                              <dt className="text-[#5C5C66]">Verified at</dt>
                              <dd className="text-xs text-[#121214]">{formatAbsoluteTime(pollData.settlement.verifiedAt)}</dd>
                            </div>
                          </>
                        )}
                        {submittedSignature && (
                          <div className="flex items-center justify-between py-4 gap-4">
                            <dt className="text-[#5C5C66]">Transaction</dt>
                            <dd className="flex items-center gap-1.5">
                              <span className="font-mono text-xs text-[#121214]">{submittedSignature.slice(0, 6)}…{submittedSignature.slice(-6)}</span>
                              <CopyButton value={submittedSignature} size="icon" ariaLabel="Copy transaction signature" />
                              <a href={getSolscanTxUrl(submittedSignature)} target="_blank" rel="noopener noreferrer" aria-label="View transaction on Solscan" className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[#5C5C66] hover:bg-white hover:text-[#7C3AED] transition-colors">
                                <ExternalLink className="h-3.5 w-3.5" />
                              </a>
                            </dd>
                          </div>
                        )}
                      </dl>
                    </>
                  ) : pollData?.attempt.status === 'underpaid' ? (
                    <>
                      <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-amber-50 text-amber-700">
                        <AlertTriangle className="h-8 w-8" />
                      </div>
                      <h1 className="mt-6 font-serif text-3xl font-semibold text-[#121214]">Partial payment received</h1>
                      {pollData.settlement ? (
                        <p className="mt-3 text-sm text-[#5C5C66] leading-relaxed">
                          You paid <strong className="font-mono text-[#121214]">{formatUsdcRaw(pollData.settlement.amountRaw)} USDC</strong> of <strong className="font-mono text-[#121214]">{formatUsdcRaw(pollData.settlement.outstandingBeforeRaw)} USDC</strong>. <br />
                          <strong className="font-mono text-[#121214]">{formatUsdcRaw((BigInt(pollData.settlement.outstandingBeforeRaw) - BigInt(pollData.settlement.amountRaw)).toString())} USDC</strong> remains.
                        </p>
                      ) : (
                        <p className="mt-3 text-sm text-[#5C5C66] leading-relaxed">The confirmed amount was less than the outstanding balance.</p>
                      )}
                      {submittedSignature && (
                        <div className="mt-6 flex items-center justify-between rounded-xl border border-[#E6E3DE] bg-[#FAF9F7] px-4 py-3 text-xs">
                          <span className="text-[#5C5C66]">Signature</span>
                          <AddressDisplay value={submittedSignature} type="tx" explorerLink />
                        </div>
                      )}
                      <button type="button" onClick={resetToTokenSelection} className="mt-8 group inline-flex min-h-[52px] w-full items-center justify-center gap-2 rounded-2xl bg-[#7C3AED] px-6 py-3.5 text-sm font-semibold text-white hover:bg-[#6D28D9] transition-all">
                        <span>Pay remaining balance</span>
                        <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-1" />
                      </button>
                    </>
                  ) : pollData?.attempt.status === 'expired' ? (
                    <>
                      <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-[#F4F2EE] text-[#5C5C66]">
                        <Clock className="h-8 w-8" />
                      </div>
                      <h1 className="mt-6 font-serif text-3xl font-semibold text-[#121214]">Payment session expired</h1>
                      <p className="mt-3 text-sm text-[#5C5C66] leading-relaxed">This payment attempt expired before confirmation. Start over to create a fresh quote.</p>
                      {submittedSignature && (
                        <div className="mt-6 flex items-center justify-between rounded-xl border border-[#E6E3DE] bg-[#FAF9F7] px-4 py-3 text-xs">
                          <span className="text-[#5C5C66]">Signature</span>
                          <AddressDisplay value={submittedSignature} type="tx" explorerLink />
                        </div>
                      )}
                      <button type="button" onClick={resetToTokenSelection} className="mt-8 inline-flex min-h-[52px] w-full items-center justify-center rounded-2xl bg-[#121214] px-6 py-3.5 text-sm font-semibold text-white hover:bg-[#27272A] transition-all">
                        Start over
                      </button>
                    </>
                  ) : (
                    <>
                      <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-red-50 text-red-600">
                        <XCircle className="h-8 w-8" />
                      </div>
                      <h1 className="mt-6 font-serif text-3xl font-semibold text-[#121214]">Payment failed</h1>
                      <p className="mt-3 text-sm text-[#5C5C66] leading-relaxed">
                        {signingError || 'The transaction did not succeed on-chain. No settlement was recorded.'}
                      </p>
                      {submittedSignature && (
                        <div className="mt-6 flex items-center justify-between rounded-xl border border-[#E6E3DE] bg-[#FAF9F7] px-4 py-3 text-xs">
                          <span className="text-[#5C5C66]">Signature</span>
                          <AddressDisplay value={submittedSignature} type="tx" explorerLink />
                        </div>
                      )}
                      <button type="button" onClick={resetToTokenSelection} className="mt-8 inline-flex min-h-[52px] w-full items-center justify-center rounded-2xl bg-[#121214] px-6 py-3.5 text-sm font-semibold text-white hover:bg-[#27272A] transition-all">
                        Try again
                      </button>
                    </>
                  )}
                </div>
              )}
            </motion.div>
          )}

          {/* Active Flow states (Grid Layout) */}
          {isActiveFlow && checkout && (
            <motion.div
              key="active-flow"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.4, ease: easeOutExpo }}
              className="grid items-center gap-10 lg:grid-cols-12 lg:gap-16 w-full"
            >
              
              {/* Left Column — Invoice Details */}
              <div className="lg:col-span-5">
                <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#5C5C66]">
                  Pay {checkout.merchantName}
                </p>
                <div className="mt-3 flex items-baseline gap-2">
                  <span className="font-serif text-6xl font-semibold tracking-tight text-[#121214] tabular-nums">
                    {checkout.currencySymbol}{checkout.amountDisplay}
                  </span>
                </div>
                {checkout.description && (
                  <p className="mt-2 text-base text-[#5C5C66]">{checkout.description}</p>
                )}

                <details className="group mt-8">
                  <summary className="flex cursor-pointer items-center justify-between border-t border-[#E6E3DE] pt-5 text-sm font-medium text-[#5C5C66] hover:text-[#121214] transition-colors list-none select-none">
                    <span>Transaction details</span>
                    <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" />
                  </summary>
                  <div className="mt-4 space-y-3 rounded-2xl border border-[#E6E3DE] bg-[#FAF9F7] p-5 text-sm">
                    <div className="flex justify-between">
                      <span className="text-[#5C5C66]">Settlement target</span>
                      <span className="font-mono text-[#121214]">{outstandingUsdcDisplay} USDC</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[#5C5C66]">Network</span>
                      <span className="text-[#121214]">Solana</span>
                    </div>
                    {isPartialInvoice && (
                      <div className="mt-4 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800 border border-amber-200">
                        Partial payment already received. Original total was {checkout.settlementTargetDisplay} USDC.
                      </div>
                    )}
                  </div>
                </details>
              </div>

              {/* Right Column — Action Area */}
              <div className="lg:col-span-7">
                <AnimatePresence mode="wait">
                  {/* Step 1: Select Token */}
                  {step === 'select_token' && (
                    <motion.div
                      key="select-token"
                      initial={{ opacity: 0, x: 20 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: -20 }}
                      transition={{ duration: 0.3, ease: easeOutExpo }}
                      className="rounded-3xl border border-[#E6E3DE] bg-white p-6 sm:p-8 shadow-sm"
                    >
                      <h2 className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#5C5C66] mb-5">Select payment method</h2>

                      {quoteBanner && <div className="mb-5"><InlineAlert tone="info" message={quoteBanner} /></div>}
                      {quoteError && <div className="mb-5"><InlineAlert tone="error" message={quoteError} /></div>}

                      {enabledTokens.length === 0 ? (
                        <InlineAlert tone="error" message="No payment tokens are currently enabled for this checkout." />
                      ) : (
                        <div className="space-y-3" role="radiogroup">
                          {enabledTokens.map((tok) => {
                            const isSelected = selectedToken?.id === tok.id;
                            const isDirectUsdc = tok.symbol.toUpperCase() === 'USDC';
                            return (
                              <button
                                key={tok.id}
                                type="button"
                                role="radio"
                                aria-checked={isSelected}
                                onClick={() => {
                                  setSelectedTokenId(tok.id);
                                  setQuoteError(null);
                                }}
                                className={cn(
                                  'group relative flex w-full min-h-[72px] items-center justify-between gap-3 rounded-2xl border p-5 text-left transition-all duration-200',
                                  isSelected
                                    ? 'border-[#7C3AED] bg-[#EDE9FE]/20 shadow-sm ring-1 ring-[#7C3AED]/20'
                                    : 'border-[#E6E3DE] bg-white hover:border-[#A78BFA] hover:shadow-md hover:-translate-y-0.5'
                                )}
                              >
                                <div className="flex items-center gap-4">
                                  <div className={cn(
                                    "flex h-11 w-11 items-center justify-center rounded-full font-semibold text-base",
                                    isDirectUsdc ? "bg-[#16A34A]/10 text-[#16A34A]" : "bg-[#F4F2EE] text-[#5C5C66]"
                                  )}>
                                    {tok.symbol.slice(0, 1)}
                                  </div>
                                  <div>
                                    <div className="flex items-center gap-2">
                                      <span className="font-semibold text-base text-[#121214]">{tok.symbol}</span>
                                      {isDirectUsdc && <span className="text-[10px] font-bold uppercase bg-emerald-100 text-emerald-700 px-2 py-0.5 rounded-md">Direct</span>}
                                    </div>
                                    <p className="text-xs text-[#5C5C66] mt-0.5">
                                      {isDirectUsdc ? 'No swap needed' : `Swap ${tok.symbol} to USDC`}
                                    </p>
                                  </div>
                                </div>
                                <div className={cn(
                                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 transition-colors",
                                  isSelected ? "border-[#7C3AED] bg-[#7C3AED]" : "border-[#E6E3DE] bg-white group-hover:border-[#A78BFA]"
                                )}>
                                  {isSelected && <div className="h-2.5 w-2.5 rounded-full bg-white" />}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      )}

                      <button
                        type="button"
                        disabled={quoting || !selectedToken || !isOnline}
                        onClick={() => void requestQuote(0)}
                        className="mt-8 group inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl bg-[#7C3AED] px-6 py-4 text-base font-semibold text-white transition-all hover:bg-[#6D28D9] hover:shadow-lg hover:-translate-y-0.5 disabled:opacity-50 disabled:hover:translate-y-0 disabled:hover:shadow-none"
                      >
                        {quoting ? (
                          <Loader2 className="h-5 w-5 animate-spin" />
                        ) : (
                          <>
                            <span>Review {selectedToken?.symbol || ''} quote</span>
                            <ArrowRight className="h-5 w-5 transition-transform group-hover:translate-x-1" />
                          </>
                        )}
                      </button>
                    </motion.div>
                  )}

                  {/* Step 2: Confirm Quote */}
                  {step === 'confirm_quote' && quote && selectedToken && (
                    <motion.div
                      key="confirm-quote"
                      initial={{ opacity: 0, x: 20 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: -20 }}
                      transition={{ duration: 0.3, ease: easeOutExpo }}
                      className="rounded-3xl border border-[#E6E3DE] bg-white p-6 sm:p-8 shadow-sm"
                    >
                      <div className="flex items-center justify-between gap-3 mb-6">
                        <h2 className="font-serif text-2xl font-semibold text-[#121214]">Confirm quote</h2>
                        <span className={cn(
                          "inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-mono text-xs font-semibold tabular-nums",
                          secondsLeft === 0 ? "border-red-200 bg-red-50 text-red-700"
                            : secondsLeft < 15 ? "border-amber-300 bg-amber-50 text-amber-900 animate-pulse"
                            : "border-[#E6E3DE] bg-[#FAF9F7] text-[#121214]"
                        )}>
                          <Clock className="h-3.5 w-3.5" />
                          <span>{secondsLeft === 0 ? 'Expired' : `${secondsLeft}s`}</span>
                        </span>
                      </div>

                      <div className="sr-only" aria-live="polite">{announcedBucket}</div>
                      {quoteError && <div className="mb-5"><InlineAlert tone="error" message={quoteError} /></div>}

                      <dl className="divide-y divide-[#E6E3DE] rounded-2xl border border-[#E6E3DE] bg-[#FAF9F7] px-5 text-sm mb-8">
                        <div className="flex items-center justify-between py-5 gap-4">
                          <dt className="text-[#5C5C66]">You pay</dt>
                          <dd className="font-mono font-semibold tabular-nums text-[#121214]">
                            {formatRawAmount(quote.inputAmountRaw, selectedToken.decimals, { minFractionDigits: 2, maxFractionDigits: selectedToken.decimals })} {selectedToken.symbol}
                          </dd>
                        </div>
                        <div className="flex items-center justify-between py-5 gap-4">
                          <dt className="text-[#5C5C66]">Expected USDC</dt>
                          <dd className="font-mono tabular-nums text-[#121214]">
                            {formatUsdcRaw(quote.expectedOutputRaw)} USDC
                          </dd>
                        </div>
                        <div className="flex items-center justify-between py-5 gap-4">
                          <dt className="text-[#5C5C66]">
                            Minimum USDC
                            <span className="block text-[10px] text-[#5C5C66]/70 uppercase tracking-wider mt-1">Guaranteed on-chain</span>
                          </dt>
                          <dd className="font-mono font-semibold tabular-nums text-[#16A34A]">
                            {formatUsdcRaw(quote.minimumOutputRaw)} USDC
                          </dd>
                        </div>
                      </dl>

                      {secondsLeft === 0 ? (
                        <div className="space-y-3">
                          <InlineAlert tone="warning" message="This quote expired. Request a fresh quote to lock the current rate." />
                          <button type="button" onClick={() => void requestQuote(0)} disabled={quoting || !isOnline} className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl bg-[#121214] px-6 py-4 text-sm font-semibold text-white hover:bg-[#27272A] transition-all">
                            {quoting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                            Get new quote
                          </button>
                        </div>
                      ) : !connected || !publicKey ? (
                        <button type="button" onClick={() => setWalletPickerOpen(true)} disabled={!isOnline} className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl bg-[#121214] px-6 py-4 text-base font-semibold text-white hover:bg-[#27272A] transition-all">
                          <Wallet className="h-5 w-5" />
                          Connect wallet to pay
                        </button>
                      ) : (
                        <button type="button" disabled={!isOnline} onClick={() => void handleConfirmAndPay()} className="group inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl bg-[#7C3AED] px-6 py-4 text-base font-semibold text-white transition-all hover:bg-[#6D28D9] hover:shadow-lg hover:-translate-y-0.5 disabled:opacity-50">
                          <ShieldCheck className="h-5 w-5" />
                          <span>Confirm and pay</span>
                        </button>
                      )}

                      <button type="button" onClick={() => { setQuote(null); setQuoteError(null); setStep('select_token'); }} className="mt-5 w-full py-2 text-sm font-medium text-[#5C5C66] hover:text-[#121214] transition-colors">
                        Choose a different token
                      </button>
                    </motion.div>
                  )}

                  {/* Step 3: Signing / Preparing */}
                  {step === 'signing' && (
                    <motion.div
                      key="signing"
                      initial={{ opacity: 0, x: 20 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: -20 }}
                      transition={{ duration: 0.3, ease: easeOutExpo }}
                      className="rounded-3xl border border-[#E6E3DE] bg-white p-6 sm:p-8 shadow-sm"
                    >
                      <div className="flex items-center gap-4">
                        <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-[#FAF9F7] border border-[#E6E3DE]">
                          {signingError ? <AlertCircle className="h-6 w-6 text-red-600" /> : <Loader2 className="h-6 w-6 animate-spin text-[#7C3AED]" />}
                        </div>
                        <div>
                          <h2 className="font-serif text-xl font-semibold text-[#121214]">
                            {signingError ? 'Action needed' : signingPhase === 'attempt' ? 'Creating payment attempt…' : signingPhase === 'prepare' ? 'Preparing transaction…' : signingPhase === 'wallet' ? 'Approve in your wallet' : 'Submitting signed transaction…'}
                          </h2>
                          <p className="mt-1 text-sm text-[#5C5C66]">
                            {signingError ? 'Review the details below and retry.' : signingPhase === 'wallet' ? 'Confirm the transaction in your Solana wallet extension or app.' : 'Please keep this tab open.'}
                          </p>
                        </div>
                      </div>

                      {signingError && (
                        <div className="mt-8 space-y-3">
                          <InlineAlert tone="error" message={signingError} />
                          <div className="flex flex-col gap-3">
                            {connected && publicKey ? (
                              <button type="button" disabled={!isOnline} onClick={() => void handleConfirmAndPay()} className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl bg-[#7C3AED] px-6 py-4 text-sm font-semibold text-white hover:bg-[#6D28D9] transition-all disabled:opacity-50">
                                Retry signing
                              </button>
                            ) : (
                              <button type="button" onClick={() => setWalletPickerOpen(true)} className="inline-flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl bg-[#121214] px-6 py-4 text-sm font-semibold text-white hover:bg-[#27272A] transition-all">
                                <Wallet className="h-5 w-5" /> Reconnect wallet
                              </button>
                            )}
                            <button type="button" onClick={resetToTokenSelection} className="min-h-[48px] w-full text-sm font-medium text-[#5C5C66] hover:text-[#121214] transition-colors">
                              Start over with a fresh quote
                            </button>
                          </div>
                        </div>
                      )}
                    </motion.div>
                  )}

                  {/* Step 4: Polling */}
                  {step === 'polling' && (
                    <motion.div
                      key="polling"
                      initial={{ opacity: 0, x: 20 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: -20 }}
                      transition={{ duration: 0.3, ease: easeOutExpo }}
                      className="rounded-3xl border border-[#E6E3DE] bg-white p-6 sm:p-8 shadow-sm"
                    >
                      <div className="flex items-start gap-4">
                        <div className="mt-1 flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[#EDE9FE]">
                          <Loader2 className="h-6 w-6 animate-spin text-[#7C3AED]" />
                        </div>
                        <div>
                          <h2 className="font-serif text-2xl font-semibold text-[#121214]">
                            {pollData?.attempt.status === 'pending_reconciliation' ? 'Confirming on-chain' : 'Confirming payment…'}
                          </h2>
                          <p className="mt-2 text-sm text-[#5C5C66] leading-relaxed">
                            {pollData?.attempt.status === 'pending_reconciliation' ? 'This transaction is taking longer than usual. Verification is running automatically.' : 'Waiting for Solana finality and backend settlement verification.'}
                          </p>
                        </div>
                      </div>

                      {pollWarning && <div className="mt-5"><InlineAlert tone="warning" message={pollWarning} /></div>}

                      {submittedSignature && (
                        <div className="mt-8 rounded-2xl border border-[#E6E3DE] bg-[#FAF9F7] p-5">
                          <p className="text-[10px] font-semibold uppercase tracking-[0.15em] text-[#5C5C66] mb-2">Transaction signature</p>
                          <div className="flex items-center justify-between gap-2">
                            <AddressDisplay value={submittedSignature} type="tx" explorerLink />
                          </div>
                        </div>
                      )}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      {/* Minimal Footer */}
      <footer className="py-8 text-center lg:absolute lg:bottom-0 lg:inset-x-0 lg:py-6 pointer-events-none">
        <p className="pointer-events-auto inline-flex items-center gap-1.5 text-[11px] font-medium text-[#5C5C66]">
          <ShieldCheck className="h-3 w-3" />
          Secured by null. Non-custodial.
        </p>
      </footer>
      
      <WalletPickerModal
        open={walletPickerOpen}
        onClose={() => setWalletPickerOpen(false)}
      />
    </div>
  );
}
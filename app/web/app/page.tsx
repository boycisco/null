'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useWallet } from '@solana/wallet-adapter-react';
import { motion, AnimatePresence } from 'motion/react';
import {
  ArrowRight,
  Loader2,
  Wallet,
  AlertTriangle,
  Globe2,
  ArrowDownRight,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthContext';
import { truncateAddress } from '@/lib/utils/amounts';
import { InlineAlert } from '@/components/ui/Primitives';
import { WalletControls } from '@/components/wallet/WalletControls';
import { CreateMerchantForm } from '@/components/merchant/OnboardingCard';
import { WalletPickerModal } from '@/components/wallet/WalletPickerModal';

const easeOutExpo: [number, number, number, number] = [0.22, 1, 0.36, 1];

const fadeUp = {
  hidden: { opacity: 0, y: 20 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.6, ease: easeOutExpo },
  },
};

const fadeIn = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: { duration: 0.8, ease: easeOutExpo },
  },
};

const staggerContainer = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: { staggerChildren: 0.15, delayChildren: 0.1 },
  },
};

const staggerItem = {
  hidden: { opacity: 0, y: 30 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.6, ease: easeOutExpo },
  },
};

export default function LandingPage() {
  const { connected, publicKey } = useWallet();
  const [walletPickerOpen, setWalletPickerOpen] = useState(false);
  
  const {
    isHydrated,
    isAuthenticated,
    merchants,
    isLoadingMerchants,
    isSigningIn,
    signIn,
    signInError,
    accountSuspended,
    resetSuspendedState,
  } = useAuth();

  // Show two invoices ONLY when the onboarding form is present.
  // Otherwise, show just one.
  const showOnboardingForm = isAuthenticated && !isLoadingMerchants && merchants.length === 0;

  return (
    <div className="relative min-h-screen bg-[#FAF9F7] text-[#121214] flex flex-col">
      {/* Floating Wallet Pill */}
      <motion.div
        initial={{ opacity: 0, y: -10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5, delay: 0.2 }}
        className="fixed right-4 top-4 z-50 sm:right-8 sm:top-6"
      >
        <WalletControls variant="merchant" />
      </motion.div>

      {/* Main */}
      <main className="flex-1 pt-24 sm:pt-32">
        {/* ---------- Hero ---------- */}
        <section className="mx-auto w-full max-w-6xl px-5 pb-16 sm:px-8 sm:pb-24 lg:pb-32">
          <div className="grid items-center gap-14 lg:grid-cols-12 lg:gap-16">
            {/* Left — copy + auth flow */}
            <motion.div
              variants={fadeUp}
              initial="hidden"
              animate="visible"
              className="lg:col-span-7"
            >
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#7C3AED]">
                Crypto payments, simplified
              </p>
              <h1 className="mt-5 max-w-2xl font-serif text-5xl font-semibold tracking-[-0.02em] text-[#121214] leading-[1.02] sm:text-6xl lg:text-[4.2rem] [text-wrap:balance]">
                Accept crypto.{' '}
                <br className="hidden sm:block" />
                Get paid in USDC.
              </h1>
              <p className="mt-6 max-w-xl text-lg leading-relaxed text-[#5C5C66] sm:text-xl">
                Send a payment link. Your customer pays with whatever crypto they
                already hold. You receive USDC, straight to your wallet — no
                custody, no bank account required.
              </p>

              {/* CTA / auth flow */}
              <div className="mt-10 max-w-xl">
                <AnimatePresence mode="wait">
                  {!isHydrated ? (
                    <motion.div
                      key="checking"
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      className="flex items-center gap-2 text-sm text-[#5C5C66]"
                    >
                      <Loader2 className="h-4 w-4 animate-spin text-[#7C3AED]" />
                      <span>Checking session…</span>
                    </motion.div>
                  ) : accountSuspended ? (
                    <motion.div
                      key="suspended"
                      initial={{ opacity: 0, scale: 0.98 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0 }}
                      className="rounded-2xl border border-red-200 bg-white p-6"
                    >
                      <div className="flex items-start gap-3">
                        <AlertTriangle
                          className="mt-0.5 h-5 w-5 shrink-0 text-red-600"
                          aria-hidden="true"
                        />
                        <div>
                          <h2 className="font-serif text-lg font-semibold text-[#121214]">
                            Account suspended
                          </h2>
                          <p className="mt-1 text-sm text-[#5C5C66]">
                            Your account is currently suspended. Contact support
                            for assistance.
                          </p>
                          <button
                            type="button"
                            onClick={resetSuspendedState}
                            className="mt-4 text-xs font-semibold text-[#7C3AED] hover:underline"
                          >
                            Try another wallet
                          </button>
                        </div>
                      </div>
                    </motion.div>
                  ) : isAuthenticated ? (
                    isLoadingMerchants ? (
                      <motion.div
                        key="loading-workspace"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        className="flex items-center gap-2.5 text-sm text-[#5C5C66]"
                      >
                        <Loader2
                          className="h-4 w-4 animate-spin text-[#7C3AED]"
                          aria-hidden="true"
                        />
                        <span>Loading your workspace…</span>
                      </motion.div>
                    ) : merchants.length === 0 ? (
                      <motion.div
                        key="onboarding-form"
                        initial={{ opacity: 0, y: 20 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -20 }}
                        transition={{ duration: 0.5, ease: easeOutExpo }}
                        className="rounded-3xl border border-[#E6E3DE] bg-white p-6 shadow-sm sm:p-8"
                      >
                        <h2 className="font-serif text-2xl font-semibold text-[#121214]">
                          Create your merchant profile
                        </h2>
                        <p className="mt-1.5 text-sm text-[#5C5C66]">
                          Set your business name and default pricing currency to
                          get started.
                        </p>
                        <div className="mt-6">
                          <CreateMerchantForm redirectOnSuccess />
                        </div>
                      </motion.div>
                    ) : (
                      <motion.div
                        key="dashboard-cta"
                        initial={{ opacity: 0, y: 20 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -20 }}
                        className="flex flex-wrap items-center gap-3"
                      >
                        <Link
                          href="/invoices"
                          className="group inline-flex min-h-[52px] items-center justify-center gap-2 rounded-full bg-[#121214] px-7 py-3.5 text-sm font-semibold text-white transition-all hover:bg-[#27272A] hover:shadow-lg hover:-translate-y-0.5"
                        >
                          <span>Open dashboard</span>
                          <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-1" aria-hidden="true" />
                        </Link>
                        <Link
                          href="/settings"
                          className="inline-flex min-h-[52px] items-center justify-center rounded-full border border-[#E6E3DE] bg-white px-6 py-3.5 text-sm font-medium text-[#121214] transition-all hover:bg-[#F4F2EE] hover:shadow-md hover:-translate-y-0.5"
                        >
                          Settings
                        </Link>
                      </motion.div>
                    )
                  ) : (
                    <motion.div
                      key="auth-flow"
                      initial={{ opacity: 0, y: 20 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -20 }}
                      transition={{ duration: 0.5 }}
                      className="space-y-4"
                    >
                      {signInError && (
                        <InlineAlert tone="error" message={signInError} />
                      )}

                      {!connected || !publicKey ? (
                        <div className="flex flex-wrap items-center gap-4">
                          <button
                            type="button"
                            onClick={() => setWalletPickerOpen(true)}
                            className="group inline-flex min-h-[52px] items-center justify-center gap-2.5 rounded-full bg-[#7C3AED] px-7 py-3.5 text-sm font-semibold text-white shadow-sm transition-all hover:bg-[#6D28D9] hover:shadow-lg hover:-translate-y-0.5"
                          >
                            <Wallet className="h-4 w-4" aria-hidden="true" />
                            <span>Start accepting payments</span>
                            <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-1" aria-hidden="true" />
                          </button>
                        </div>
                      ) : (
                        <div className="rounded-2xl border border-[#E6E3DE] bg-white p-6">
                          <p className="text-xs font-medium text-[#5C5C66]">
                            Connected wallet{' '}
                            <span className="font-mono text-[#121214]">
                              {truncateAddress(publicKey.toBase58(), 6, 6)}
                            </span>
                          </p>
                          <p className="mt-1.5 text-sm text-[#5C5C66]">
                            Sign a read-only authentication message to open your
                            merchant session. This does not move funds.
                          </p>
                          <div className="mt-4 flex flex-wrap gap-3">
                            <button
                              type="button"
                              onClick={() => void signIn()}
                              disabled={isSigningIn}
                              className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-full bg-[#7C3AED] px-6 py-3 text-sm font-semibold text-white transition-all hover:bg-[#6D28D9] hover:shadow-md hover:-translate-y-0.5 disabled:opacity-60 disabled:hover:translate-y-0 disabled:hover:shadow-none"
                            >
                              {isSigningIn && (
                                <Loader2
                                  className="h-4 w-4 animate-spin"
                                  aria-hidden="true"
                                />
                              )}
                              <span>
                                {isSigningIn ? 'Awaiting signature…' : 'Sign in'}
                              </span>
                            </button>
                          </div>
                        </div>
                      )}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              <p className="mt-8 text-xs text-[#5C5C66]">
                Works with Phantom, Solflare, Backpack · No passwords · No seed
                phrase sharing
              </p>
            </motion.div>

            {/* Right — Invoice previews */}
            <motion.div
              variants={staggerContainer}
              initial="hidden"
              animate="visible"
              className="lg:col-span-5 flex flex-col gap-6"
            >
              {/* Invoice 1: Paid (Always visible) */}
              <motion.div
                variants={staggerItem}
                className="relative rounded-3xl border border-[#E6E3DE] bg-white p-7 shadow-sm transition-all duration-300 hover:shadow-md hover:-translate-y-1"
              >
                <div className="flex items-center justify-between border-b border-[#E6E3DE] pb-4">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#5C5C66]">
                    Invoice #1042
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-700">
                    Paid
                  </span>
                </div>

                <p className="mt-6 font-serif text-4xl font-semibold tracking-tight text-[#121214] tabular-nums">
                  $2,400
                  <span className="text-xl font-normal text-[#5C5C66]">.00</span>
                </p>
                <p className="mt-1 text-xs text-[#5C5C66]">Paid with 46.15 SOL</p>

                <div className="mt-6 space-y-3 border-t border-[#E6E3DE] pt-5 text-sm">
                  <div className="flex items-center justify-between">
                    <span className="text-[#5C5C66]">Customer paid</span>
                    <span className="font-mono text-[#121214]">46.15 SOL</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[#5C5C66]">You received</span>
                    <span className="font-mono font-semibold text-[#121214]">
                      2,400.00 USDC
                    </span>
                  </div>
                </div>

                <div className="mt-6 flex items-start gap-2 rounded-xl bg-[#FAF9F7] px-3 py-2.5 text-[11px] leading-relaxed text-[#5C5C66]">
                  <ShieldCheck
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600"
                    aria-hidden="true"
                  />
                  <span>
                    Funds verified on-chain and settled directly to your wallet
                  </span>
                </div>
              </motion.div>

              {/* Invoice 2: Open (Conditionally visible ONLY when form is shown) */}
              {showOnboardingForm && (
                <motion.div
                  variants={staggerItem}
                  className="relative rounded-3xl border border-[#E6E3DE] bg-white p-7 shadow-sm transition-all duration-300 hover:shadow-md hover:-translate-y-1"
                >
                  <div className="flex items-center justify-between border-b border-[#E6E3DE] pb-4">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#5C5C66]">
                      Invoice #1043
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-700">
                      Open
                    </span>
                  </div>

                  <p className="mt-6 font-serif text-4xl font-semibold tracking-tight text-[#121214] tabular-nums">
                    $850
                    <span className="text-xl font-normal text-[#5C5C66]">.00</span>
                  </p>
                  <p className="mt-1 text-xs text-[#5C5C66]">
                    Awaiting customer payment
                  </p>

                  <div className="mt-6 space-y-3 border-t border-[#E6E3DE] pt-5 text-sm">
                    <div className="flex items-center justify-between">
                      <span className="text-[#5C5C66]">Settlement target</span>
                      <span className="font-mono font-semibold text-[#121214]">
                        850.00 USDC
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-[#5C5C66]">Destination</span>
                      <span className="font-mono text-[#121214]">GmpR…na1e</span>
                    </div>
                  </div>

                  <div className="mt-6 flex items-center justify-between rounded-xl border border-[#E6E3DE] bg-[#FAF9F7] px-3 py-2.5 text-[11px] font-medium text-[#121214]">
                    <span>Share payment link</span>
                    <ArrowRight
                      className="h-3.5 w-3.5 text-[#5C5C66]"
                      aria-hidden="true"
                    />
                  </div>
                </motion.div>
              )}
            </motion.div>
          </div>
        </section>

        {/* ---------- How it works ---------- */}
        <motion.section
          initial="hidden"
          whileInView="visible"
          viewport={{ once: true, margin: "-100px" }}
          variants={fadeIn}
          className="border-t border-[#E6E3DE] bg-white"
        >
          <div className="mx-auto max-w-6xl px-5 py-20 sm:px-8 sm:py-28">
            <div className="max-w-2xl">
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#7C3AED]">
                How it works
              </p>
              <h2 className="mt-4 font-serif text-3xl font-semibold tracking-tight text-[#121214] sm:text-4xl">
                Crypto complexity, handled behind the scenes.
              </h2>
            </div>

            <div className="mt-14 grid gap-12 md:grid-cols-3 md:gap-10">
              {[
                {
                  icon: Globe2,
                  title: "Price in your currency",
                  desc: "Bill in USD, EUR, NGN, or ten other currencies. We handle the conversion to USDC at the moment the invoice is created.",
                  color: "text-[#7C3AED] bg-[#EDE9FE]"
                },
                {
                  icon: ArrowDownRight,
                  title: "Customers pay their way",
                  desc: "They use whatever crypto they already hold — any Solana wallet, any supported token. No account, no signup.",
                  color: "text-[#7C3AED] bg-[#EDE9FE]"
                },
                {
                  icon: Zap,
                  title: "You receive USDC",
                  desc: "Every payment lands as USDC in your verified wallet. No custody, no middleman holding your money, no payout delays.",
                  color: "text-emerald-600 bg-emerald-50"
                }
              ].map((feature) => (
                <motion.div
                  key={feature.title}
                  variants={fadeUp}
                  className="group cursor-default"
                >
                  <div className={`flex h-10 w-10 items-center justify-center rounded-xl transition-transform group-hover:scale-110 ${feature.color}`}>
                    <feature.icon className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <h3 className="mt-5 font-serif text-xl font-semibold text-[#121214]">
                    {feature.title}
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-[#5C5C66]">
                    {feature.desc}
                  </p>
                </motion.div>
              ))}
            </div>
          </div>
        </motion.section>
      </main>

      {/* =====================================================================
          Premium footer — dark, multi-column
          ===================================================================== */}
      <footer className="bg-[#0F0F12] text-white">
        <div className="mx-auto max-w-6xl px-5 py-16 sm:px-8 sm:py-20">
          <div className="grid gap-12 md:grid-cols-12">
            {/* Brand */}
            <div className="md:col-span-6">
              <span className="font-serif text-2xl font-semibold text-white">
                null
              </span>
              <p className="mt-4 max-w-xs text-sm leading-relaxed text-[#A1A1AA]">
                Non-custodial crypto checkout infrastructure for merchants who
                want to accept crypto without the complexity.
              </p>
              <div className="mt-6 flex flex-wrap items-center gap-2 text-[11px] font-medium text-[#71717A]">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2.5 py-1 transition-colors hover:bg-white/10">
                  <span
                    className="h-1.5 w-1.5 rounded-full bg-emerald-400"
                    aria-hidden="true"
                  />
                  Mainnet
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2.5 py-1 transition-colors hover:bg-white/10">
                  Built on Solana
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2.5 py-1 transition-colors hover:bg-white/10">
                  Powered by CoinGecko
                </span>
              </div>
            </div>

            {/* Product */}
            <div className="md:col-span-3">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#71717A]">
                Product
              </p>
              <ul className="mt-4 space-y-2.5 text-sm text-[#D4D4D8]">
                <li>
                  <Link
                    href="/"
                    className="transition-colors hover:text-white"
                  >
                    Overview
                  </Link>
                </li>
                <li>
                  <Link
                    href="/invoices"
                    className="transition-colors hover:text-white"
                  >
                    Dashboard
                  </Link>
                </li>
                <li>
                  <Link
                    href="/settings"
                    className="transition-colors hover:text-white"
                  >
                    Settings
                  </Link>
                </li>
              </ul>
            </div>

            {/* Resources */}
            <div className="md:col-span-3">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#71717A]">
                Resources
              </p>
              <ul className="mt-4 space-y-2.5 text-sm text-[#D4D4D8]">
                <li>
                  <a
                    href="https://solana.com"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="transition-colors hover:text-white"
                  >
                    Solana
                  </a>
                </li>
                <li>
                  <a
                    href="https://phantom.app"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="transition-colors hover:text-white"
                  >
                    Phantom
                  </a>
                </li>
                <li>
                  <a
                    href="https://solscan.io"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="transition-colors hover:text-white"
                  >
                    Explorer
                  </a>
                </li>
              </ul>
            </div>
          </div>

          <div className="mt-16 flex flex-col items-start justify-between gap-4 border-t border-white/10 pt-8 sm:flex-row sm:items-center">
            <p className="text-xs text-[#71717A]">
              © {new Date().getFullYear()} null. All rights reserved.
            </p>
            <div className="flex gap-5 text-xs text-[#71717A]">
              <span>Solana · USDC</span>
              <span>v1.0</span>
            </div>
          </div>
        </div>
      </footer>

      <WalletPickerModal
        open={walletPickerOpen}
        onClose={() => setWalletPickerOpen(false)}
      />
    </div>
  );
}
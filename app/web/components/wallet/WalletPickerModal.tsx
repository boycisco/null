'use client';

import React, { useEffect } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { WalletReadyState } from '@solana/wallet-adapter-base';
import { X, Loader2, ExternalLink } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Custom wallet selection modal.
 *
 * Replaces @solana/wallet-adapter-react-ui's WalletModal, which fails to
 * render under Next.js 15 + React 19 (its portal-based modal does not
 * mount — no DOM elements appear, no errors are thrown). This inline
 * modal uses useWallet().select(name) to drive the connection through the
 * standard wallet-adapter-react flow. Zero external UI dependency.
 *
 * Handles four state buckets:
 *   - Installed:   clickable, connect
 *   - Loadable:    clickable, load then connect (rare for Solana wallets)
 *   - NotDetected: displayed as "Not installed" with install link
 *   - Unsupported: hidden
 */
export function WalletPickerModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { wallets, select, connecting, connected, wallet } = useWallet();

  // Auto-close the modal on successful connection
  useEffect(() => {
    if (open && connected) {
      onClose();
    }
  }, [open, connected, onClose]);

  // Explicit connect fallback: `autoConnect={true}` in the provider should
  // trigger adapter.connect() automatically when select() is called. If
  // that fails (older library version, custom adapter edge case), call
  // adapter.connect() directly as a fallback. The 200ms delay lets the
  // library's own autoConnect effect run first — if it succeeded, the
  // adapter will already be connected or connecting by then.
  useEffect(() => {
    if (!open || !wallet) return;
    const adapter = wallet.adapter;
    if (adapter.connected || adapter.connecting) return;

    const timer = setTimeout(() => {
      if (adapter.connected || adapter.connecting) return;
      adapter.connect().catch((err) => {
        console.error('[WalletPickerModal] connect failed:', err);
      });
    }, 200);

    return () => clearTimeout(timer);
  }, [open, wallet]);

  // Escape to close + body scroll lock
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, onClose]);

  if (!open) return null;

  const sortedWallets = [...wallets].sort((a, b) => {
    const rank = (s: WalletReadyState): number => {
      switch (s) {
        case WalletReadyState.Installed:
          return 0;
        case WalletReadyState.Loadable:
          return 1;
        case WalletReadyState.NotDetected:
          return 2;
        case WalletReadyState.Unsupported:
          return 3;
        default:
          return 4;
      }
    };
    return rank(a.readyState) - rank(b.readyState);
  });

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="wallet-picker-title"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-sm rounded-2xl border border-[#E6E3DE] bg-white p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="wallet-picker-title" className="font-serif text-lg font-semibold text-[#121214]">
              Connect a wallet
            </h2>
            <p className="mt-0.5 text-xs text-[#5C5C66]">
              Choose a Solana wallet to sign in.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close wallet picker"
            className="rounded-lg p-1.5 text-[#5C5C66] hover:bg-[#F4F2EE] hover:text-[#121214]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {sortedWallets.length === 0 ? (
          <div className="mt-6 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
            No wallets detected. Install{' '}
            <a
              href="https://phantom.app"
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold underline"
            >
              Phantom
            </a>{' '}
            or{' '}
            <a
              href="https://www.okx.com/web3"
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold underline"
            >
              OKX Wallet
            </a>{' '}
            then refresh this page.
          </div>
        ) : (
          <div className="mt-5 space-y-2">
            {sortedWallets.map(({ adapter, readyState }) => {
              const installed = readyState === WalletReadyState.Installed;
              const loadable = readyState === WalletReadyState.Loadable;
              const clickable = installed || loadable;
              const busy = connecting;

              if (readyState === WalletReadyState.Unsupported) return null;

              return (
                <button
                  key={adapter.name}
                  type="button"
                  disabled={!clickable || busy}
                  onClick={() => select(adapter.name)}
                  className={cn(
                    'flex w-full min-h-[56px] items-center justify-between gap-3 rounded-xl border p-3.5 text-left transition-colors',
                    clickable
                      ? 'border-[#E6E3DE] bg-white hover:bg-[#FAF9F7]'
                      : 'border-[#E6E3DE] bg-[#FAF9F7] opacity-60 cursor-not-allowed',
                  )}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    {adapter.icon ? (
                      <img
                        src={adapter.icon}
                        alt=""
                        width={28}
                        height={28}
                        className="h-7 w-7 rounded-md"
                      />
                    ) : (
                      <div className="h-7 w-7 rounded-md bg-[#F4F2EE]" />
                    )}
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-[#121214]">
                        {adapter.name}
                      </p>
                      {!installed && readyState === WalletReadyState.NotDetected && (
                        <p className="text-[11px] text-[#5C5C66]">
                          Not installed
                        </p>
                      )}
                      {loadable && (
                        <p className="text-[11px] text-[#5C5C66]">Will load</p>
                      )}
                    </div>
                  </div>
                  {busy ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#7C3AED]" />
                  ) : !clickable ? (
                    <a
                      href={adapter.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="flex items-center gap-1 text-[11px] font-medium text-[#7C3AED] hover:underline"
                    >
                      Install
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}

        <p className="mt-5 text-center text-[11px] text-[#5C5C66]">
          By connecting a wallet, you agree to null's terms of use.
        </p>
      </div>
    </div>
  );
}
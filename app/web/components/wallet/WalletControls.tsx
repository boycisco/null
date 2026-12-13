'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useWallet } from '@solana/wallet-adapter-react';
import {
  ChevronDown,
  LogOut,
  Settings,
  Unplug,
  Wallet,
  Loader2,
  Check,
} from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthContext';
import { truncateAddress } from '@/lib/utils/amounts';
import { cn } from '@/lib/utils';
import { WalletPickerModal } from './WalletPickerModal';

export function WalletControls({ variant = 'merchant' }: { variant?: 'merchant' | 'checkout' }) {
  const { connected, publicKey, disconnect, connecting } = useWallet();
  const {
    isAuthenticated,
    activeMerchant,
    merchants,
    setActiveMerchantId,
    signedInAddress,
    signIn,
    signOut,
    isSigningIn,
  } = useAuth();

  const [menuOpen, setMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [menuOpen]);

  // Checkout variant only handles wallet connection (no merchant session needed)
  if (variant === 'checkout') {
    if (!connected || !publicKey) {
      return (
        <>
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            disabled={connecting}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-xl bg-[#121214] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#27272A] disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
          >
            <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{connecting ? 'Connecting…' : 'Connect wallet'}</span>
          </button>
          <WalletPickerModal open={pickerOpen} onClose={() => setPickerOpen(false)} />
        </>
      );
    }

    return (
      <>
        <div className="relative" ref={menuRef}>
          <button
            type="button"
            onClick={() => setMenuOpen((o) => !o)}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            className="inline-flex min-h-[44px] max-w-[200px] items-center gap-2 rounded-full border border-[#E6E3DE] bg-white px-4 py-2 text-xs font-medium text-[#121214] shadow-sm hover:bg-[#F4F2EE] transition-colors shrink-0"
          >
            <span className="h-2 w-2 rounded-full bg-[#16A34A]" aria-hidden="true" />
            <span>{truncateAddress(publicKey.toBase58(), 4, 4)}</span>
            <ChevronDown className="h-3.5 w-3.5 text-[#5C5C66]" aria-hidden="true" />
          </button>

          {menuOpen && (
            <div className="absolute right-0 mt-2 w-52 rounded-xl border border-[#E6E3DE] bg-white p-1.5 shadow-lg z-40">
              <div className="px-3 py-2 border-b border-[#E6E3DE]">
                <p className="text-[11px] text-[#5C5C66]">Connected wallet</p>
                <p className="mt-0.5 font-mono text-xs text-[#121214] truncate">
                  {truncateAddress(publicKey.toBase58(), 6, 6)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setPickerOpen(true);
                }}
                className="mt-1 flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs font-medium text-[#121214] hover:bg-[#F4F2EE]"
              >
                <Wallet className="h-3.5 w-3.5 text-[#5C5C66]" aria-hidden="true" />
                <span>Switch wallet</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  void disconnect();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs font-medium text-red-600 hover:bg-red-50"
              >
                <Unplug className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Disconnect</span>
              </button>
            </div>
          )}
        </div>
        <WalletPickerModal open={pickerOpen} onClose={() => setPickerOpen(false)} />
      </>
    );
  }

  // Merchant header variant
  if (!isAuthenticated) {
    if (!connected || !publicKey) {
      return (
        <>
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            disabled={connecting}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-full bg-[#7C3AED] px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-[#6D28D9] disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
          >
            <Wallet className="h-4 w-4" aria-hidden="true" />
            <span>{connecting ? 'Connecting…' : 'Connect wallet'}</span>
          </button>
          <WalletPickerModal open={pickerOpen} onClose={() => setPickerOpen(false)} />
        </>
      );
    }

    return (
      <>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void disconnect()}
            title="Disconnect wallet"
            className="hidden sm:inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-[#E6E3DE] bg-white px-4 py-2 font-mono text-xs text-[#5C5C66] shadow-sm hover:bg-[#F4F2EE] hover:text-[#121214] transition-colors whitespace-nowrap shrink-0"
          >
            <span>{truncateAddress(publicKey.toBase58(), 4, 4)}</span>
          </button>
          <button
            type="button"
            onClick={() => void signIn()}
            disabled={isSigningIn}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-full bg-[#7C3AED] px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-[#6D28D9] disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
          >
            {isSigningIn && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            <span>{isSigningIn ? 'Signing in…' : 'Sign in'}</span>
          </button>
        </div>
        <WalletPickerModal open={pickerOpen} onClose={() => setPickerOpen(false)} />
      </>
    );
  }

  const displayAddress = publicKey?.toBase58() ?? signedInAddress ?? '';
  const displayLabel = activeMerchant?.name ?? (displayAddress ? truncateAddress(displayAddress, 4, 4) : 'Merchant');

  return (
    <div className="relative" ref={menuRef}>
      <button
        type="button"
        onClick={() => setMenuOpen((o) => !o)}
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        className="inline-flex min-h-[40px] max-w-[200px] items-center gap-2 rounded-xl border border-[#E6E3DE] bg-white px-3 py-1.5 text-xs font-medium text-[#121214] hover:bg-[#F4F2EE] transition-colors shrink-0"
      >
        <span className="truncate">{displayLabel}</span>
        <ChevronDown className="h-3.5 w-3.5 text-[#5C5C66] shrink-0" aria-hidden="true" />
      </button>

      {menuOpen && (
        <div
          role="menu"
          className="absolute right-0 mt-2 w-60 rounded-xl border border-[#E6E3DE] bg-white p-1.5 shadow-lg z-40"
        >
          <div className="px-3 py-2 border-b border-[#E6E3DE]">
            <p className="text-[11px] text-[#5C5C66]">Signed-in wallet</p>
            <p className="mt-0.5 font-mono text-xs text-[#121214]">
              {displayAddress ? truncateAddress(displayAddress, 6, 6) : 'Active session'}
            </p>
          </div>

          {merchants.length > 1 && (
            <div className="py-1 border-b border-[#E6E3DE]">
              <p className="px-3 py-1 text-[11px] font-medium text-[#5C5C66]">Switch merchant</p>
              {merchants.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setActiveMerchantId(m.id);
                    setMenuOpen(false);
                  }}
                  className={cn(
                    'flex w-full items-center justify-between rounded-lg px-3 py-1.5 text-left text-xs hover:bg-[#F4F2EE]',
                    m.id === activeMerchant?.id ? 'font-semibold text-[#7C3AED]' : 'text-[#121214]',
                  )}
                >
                  <span className="truncate">{m.name}</span>
                  {m.id === activeMerchant?.id && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                </button>
              ))}
            </div>
          )}

          <div className="pt-1">
            <Link
              href="/settings"
              role="menuitem"
              onClick={() => setMenuOpen(false)}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-[#121214] hover:bg-[#F4F2EE]"
            >
              <Settings className="h-3.5 w-3.5 text-[#5C5C66]" aria-hidden="true" />
              <span>Merchant settings</span>
            </Link>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                void signOut();
              }}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs font-medium text-red-600 hover:bg-red-50"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Sign out</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
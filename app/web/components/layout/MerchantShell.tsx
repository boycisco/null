'use client';

import React, { useEffect } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useWallet } from '@solana/wallet-adapter-react';
import { FileText, Landmark, Settings, AlertTriangle, Loader2 } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthContext';
import { cn } from '@/lib/utils';
import { InlineAlert } from '@/components/ui/Primitives';
import { WalletControls } from '@/components/wallet/WalletControls';

const NAV_ITEMS = [
  { href: '/invoices', label: 'Invoices', icon: FileText },
  { href: '/settlements', label: 'Settlements', icon: Landmark },
] as const;

export function MerchantShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { connected, publicKey } = useWallet();
  const {
    isHydrated,
    isAuthenticated,
    accountSuspended,
    signIn,
    isSigningIn,
    signInError,
  } = useAuth();

  useEffect(() => {
    if (!isHydrated) return;
    if (!isAuthenticated && !connected && !accountSuspended) {
      router.replace('/');
    }
  }, [accountSuspended, connected, isAuthenticated, isHydrated, router]);

  return (
    <div className="h-screen bg-[#FAF9F7] text-[#121214] flex overflow-hidden">
      {/* Slim Icon Sidebar (Desktop) - Removed border, using contrast for separation */}
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-20 flex-col items-center bg-white md:flex">
        
        {/* Main Nav Icons */}
        <nav aria-label="Primary" className="mt-10 flex flex-1 flex-col items-center gap-4">
          {NAV_ITEMS.map((item) => {
            const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                title={item.label}
                className={cn(
                  'flex h-12 w-12 items-center justify-center rounded-2xl transition-all duration-200',
                  active
                    ? 'bg-[#7C3AED] text-white shadow-md shadow-[#7C3AED]/20'
                    : 'text-[#9CA3AF] hover:bg-[#F4F2EE] hover:text-[#121214]',
                )}
              >
                <Icon className="h-5 w-5" />
              </Link>
            );
          })}
        </nav>

        {/* Bottom Nav Icons */}
        <div className="mb-8 flex flex-col items-center gap-4">
          <Link
            href="/settings"
            title="Settings"
            className={cn(
              'flex h-12 w-12 items-center justify-center rounded-2xl transition-all duration-200',
              pathname === '/settings'
                ? 'bg-[#7C3AED] text-white shadow-md shadow-[#7C3AED]/20'
                : 'text-[#9CA3AF] hover:bg-[#F4F2EE] hover:text-[#121214]',
            )}
          >
            <Settings className="h-5 w-5" />
          </Link>
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="relative flex-1 md:pl-20 pb-20 md:pb-0 flex flex-col min-h-0">
        
        {/* Floating Top-Right Wallet Controls */}
        {isAuthenticated && (
          <div className="absolute right-8 top-8 z-50 hidden sm:flex">
            <WalletControls variant="merchant" />
          </div>
        )}

        {/* Adjusted pt-24 to pt-12 since we removed the duplicate pill */}
        <div className="mx-auto w-full max-w-6xl px-6 py-10 pt-12 sm:px-10 lg:px-16 flex-1 min-h-0 overflow-y-auto">
          {!isHydrated ? (
            <div className="flex min-h-[40vh] items-center justify-center">
              <Loader2 className="h-6 w-6 animate-spin text-[#7C3AED]" />
            </div>
          ) : accountSuspended ? (
            <div className="mx-auto mt-12 max-w-md rounded-3xl border border-red-200 bg-white p-8 text-center shadow-sm">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-red-50 text-red-600">
                <AlertTriangle className="h-6 w-6" />
              </div>
              <h1 className="mt-4 font-serif text-2xl font-semibold text-[#121214]">Account suspended</h1>
              <p className="mt-2 text-sm text-[#5C5C66]">Your account is currently suspended. Please contact support.</p>
              <Link href="/" className="mt-6 inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#121214] px-5 py-2.5 text-sm font-medium text-white hover:bg-[#27272A]">
                Return home
              </Link>
            </div>
          ) : !isAuthenticated ? (
            <div className="mx-auto mt-12 max-w-md rounded-3xl border border-[#E6E3DE] bg-white p-8 shadow-sm">
              <h1 className="font-serif text-2xl font-semibold text-[#121214]">Sign in</h1>
              <p className="mt-2 text-sm leading-relaxed text-[#5C5C66]">
                {connected && publicKey
                  ? 'Your wallet is connected. Sign a message to verify ownership.'
                  : 'Connect and sign in with your Solana wallet to access your dashboard.'}
              </p>
              {signInError && <InlineAlert className="mt-4" tone="error" message={signInError} />}
              <div className="mt-6 flex flex-col gap-3">
                {connected && publicKey ? (
                  <button
                    type="button"
                    onClick={() => void signIn()}
                    disabled={isSigningIn}
                    className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[#7C3AED] px-5 py-3 text-sm font-semibold text-white hover:bg-[#6D28D9]"
                  >
                    {isSigningIn && <Loader2 className="h-4 w-4 animate-spin" />}
                    {isSigningIn ? 'Waiting for signature…' : 'Sign in'}
                  </button>
                ) : (
                  <WalletControls variant="merchant" />
                )}
              </div>
            </div>
          ) : (
            children
          )}
        </div>
      </main>

      {/* Mobile Bottom Nav */}
      {isAuthenticated && (
        <nav className="fixed bottom-0 left-0 right-0 z-30 border-t border-[#E6E3DE] bg-white/95 backdrop-blur-md md:hidden">
          <div className="grid h-16 grid-cols-3">
            {[...NAV_ITEMS, { href: '/settings', label: 'Settings', icon: Settings }].map((item) => {
              const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
              const Icon = item.icon;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={cn(
                    'flex flex-col items-center justify-center gap-1 text-[11px] font-medium transition-colors',
                    active ? 'text-[#7C3AED]' : 'text-[#5C5C66]',
                  )}
                >
                  <Icon className="h-5 w-5" />
                  {item.label}
                </Link>
              );
            })}
          </div>
        </nav>
      )}
    </div>
  );
}
'use client';

import React, { useMemo } from 'react';
import { ConnectionProvider, WalletProvider } from '@solana/wallet-adapter-react';
import { WalletModalProvider } from '@solana/wallet-adapter-react-ui';
import { PhantomWalletAdapter } from '@solana/wallet-adapter-phantom';
import { ENV } from '@/lib/config/env';
import { OKXWalletAdapter } from './OKXWalletAdapter';

import '@solana/wallet-adapter-react-ui/styles.css';

/**
 * Wallet provider.
 *
 * autoConnect={true}: when a wallet is selected via useWallet().select()
 * (e.g. from WalletPickerModal), the library calls adapter.connect()
 * automatically. With autoConnect={false}, select() only sets the wallet
 * state and does not connect — which is why clicking a wallet in the
 * modal did nothing.
 *
 * autoConnect also means: if a wallet is remembered in localStorage from
 * a previous session, it re-connects on page load. After sign-out the
 * localStorage is cleared, so this only affects the "remember me"
 * behavior — which is standard.
 *
 * onError: surface wallet adapter errors to the console so failures are
 * visible instead of silent.
 */
export function SolanaWalletProvider({ children }: { children: React.ReactNode }) {
  const endpoint = ENV.solanaRpcUrl;

  const wallets = useMemo(
    () => [new PhantomWalletAdapter(), new OKXWalletAdapter()],
    [],
  );

  return (
    <ConnectionProvider endpoint={endpoint}>
      <WalletProvider
        wallets={wallets}
        autoConnect={true}
        onError={(err) => console.error('[WalletProvider] error:', err)}
      >
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
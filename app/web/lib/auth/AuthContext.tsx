'use client';

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useWallet } from '@solana/wallet-adapter-react';
import { ENV } from '@/lib/config/env';
import {
  getFriendlyErrorMessage,
  registerSessionEventHandler,
  ApiError,
} from '@/lib/api/client';
import {
  listMerchants,
  postAuthChallenge,
  postAuthLogout,
  postAuthVerify,
} from '@/lib/api/endpoints';
import type { Merchant } from '@/lib/api/types';
import { isWalletRejectionError, signExactUtf8Message } from '@/lib/solana/transactions';

const STORAGE_KEYS = {
  token: 'null.sessionToken',
  expiresAt: 'null.sessionExpiresAt',
  userId: 'null.userId',
  walletAddress: 'null.walletAddress',
  activeMerchantId: 'null.activeMerchantId',
} as const;

export interface AuthState {
  isHydrated: boolean;
  sessionToken: string | null;
  sessionExpiresAt: string | null;
  userId: string | null;
  signedInAddress: string | null;
  merchants: Merchant[];
  activeMerchant: Merchant | null;
  isLoadingMerchants: boolean;
  merchantsError: string | null;
  isSigningIn: boolean;
  signInError: string | null;
  accountSuspended: boolean;
}

interface AuthContextValue extends AuthState {
  isAuthenticated: boolean;
  signIn: () => Promise<boolean>;
  signOut: () => Promise<void>;
  refreshMerchants: () => Promise<Merchant[]>;
  setActiveMerchantId: (id: string) => void;
  clearSignInError: () => void;
  resetSuspendedState: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function clearStoredSession() {
  if (typeof window === 'undefined') return;
  sessionStorage.removeItem(STORAGE_KEYS.token);
  sessionStorage.removeItem(STORAGE_KEYS.expiresAt);
  sessionStorage.removeItem(STORAGE_KEYS.userId);
  sessionStorage.removeItem(STORAGE_KEYS.walletAddress);
  sessionStorage.removeItem(STORAGE_KEYS.activeMerchantId);
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { publicKey, signMessage, disconnect } = useWallet();

  const [isHydrated, setIsHydrated] = useState(false);
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [sessionExpiresAt, setSessionExpiresAt] = useState<string | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [signedInAddress, setSignedInAddress] = useState<string | null>(null);
  const [merchants, setMerchants] = useState<Merchant[]>([]);
  const [activeMerchantId, setActiveMerchantIdState] = useState<string | null>(null);
  const [isLoadingMerchants, setIsLoadingMerchants] = useState(false);
  const [merchantsError, setMerchantsError] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);
  const [accountSuspended, setAccountSuspended] = useState(false);

  const loadMerchantsForToken = useCallback(async (token: string): Promise<Merchant[]> => {
    setIsLoadingMerchants(true);
    setMerchantsError(null);
    try {
      const list = await listMerchants(token);
      setMerchants(list);
      setActiveMerchantIdState((prev) => {
        if (prev && list.some((m) => m.id === prev)) return prev;
        const stored = typeof window !== 'undefined'
          ? sessionStorage.getItem(STORAGE_KEYS.activeMerchantId)
          : null;
        if (stored && list.some((m) => m.id === stored)) return stored;
        return list[0]?.id ?? null;
      });
      return list;
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'ACCOUNT_INACTIVE' || err.code === 'SESSION_EXPIRED')) {
        return [];
      }
      setMerchantsError(getFriendlyErrorMessage(err));
      return [];
    } finally {
      setIsLoadingMerchants(false);
    }
  }, []);

  // Hydrate from sessionStorage on mount
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const token = sessionStorage.getItem(STORAGE_KEYS.token);
    const expiresAt = sessionStorage.getItem(STORAGE_KEYS.expiresAt);
    const uid = sessionStorage.getItem(STORAGE_KEYS.userId);
    const walletAddr = sessionStorage.getItem(STORAGE_KEYS.walletAddress);
    const storedMerchant = sessionStorage.getItem(STORAGE_KEYS.activeMerchantId);

    if (token) {
      // Check local expiration timestamp sanity (backend still authoritative)
      const expMs = expiresAt ? Date.parse(expiresAt) : NaN;
      if (!Number.isNaN(expMs) && expMs <= Date.now()) {
        clearStoredSession();
      } else {
        setSessionToken(token);
        setSessionExpiresAt(expiresAt);
        setUserId(uid);
        setSignedInAddress(walletAddr);
        if (storedMerchant) setActiveMerchantIdState(storedMerchant);
        void loadMerchantsForToken(token);
      }
    }
    setIsHydrated(true);
  }, [loadMerchantsForToken]);

  // Global 401 session / ACCOUNT_INACTIVE handler
  useEffect(() => {
    registerSessionEventHandler((reason) => {
      clearStoredSession();
      setSessionToken(null);
      setSessionExpiresAt(null);
      setUserId(null);
      setSignedInAddress(null);
      setMerchants([]);
      setActiveMerchantIdState(null);

      if (reason === 'inactive') {
        setAccountSuspended(true);
        if (pathname !== '/' && !pathname.startsWith('/pay/')) {
          router.replace('/');
        }
      } else {
        setAccountSuspended(false);
        if (pathname !== '/' && !pathname.startsWith('/pay/')) {
          router.replace('/');
        }
      }
    });

    return () => {
      registerSessionEventHandler(null);
    };
  }, [pathname, router]);

  const setActiveMerchantId = useCallback((id: string) => {
    setActiveMerchantIdState(id);
    if (typeof window !== 'undefined') {
      sessionStorage.setItem(STORAGE_KEYS.activeMerchantId, id);
    }
  }, []);

  const refreshMerchants = useCallback(async () => {
    if (!sessionToken) return [];
    return loadMerchantsForToken(sessionToken);
  }, [loadMerchantsForToken, sessionToken]);

  const signIn = useCallback(async (): Promise<boolean> => {
    setSignInError(null);
    setAccountSuspended(false);

    if (!publicKey || !signMessage) {
      setSignInError('Connect a wallet that supports message signing to continue.');
      return false;
    }

    const address = publicKey.toBase58();
    setIsSigningIn(true);

    try {
      const challenge = await postAuthChallenge({
        address,
        network: ENV.solanaCluster,
      });

      let signatureBase58: string;
      try {
        signatureBase58 = await signExactUtf8Message(challenge.message, signMessage);
      } catch (signErr) {
        if (isWalletRejectionError(signErr)) {
          setSignInError('Signature rejected. Click "Sign in" to try again.');
        } else {
          setSignInError(
            signErr instanceof Error
              ? signErr.message
              : 'Wallet failed to sign the authentication message.',
          );
        }
        return false;
      }

      const verified = await postAuthVerify({
        address,
        network: ENV.solanaCluster,
        nonce: challenge.nonce,
        signatureBase58,
      });

      sessionStorage.setItem(STORAGE_KEYS.token, verified.sessionToken);
      sessionStorage.setItem(STORAGE_KEYS.expiresAt, verified.sessionExpiresAt);
      sessionStorage.setItem(STORAGE_KEYS.userId, verified.userId);
      sessionStorage.setItem(STORAGE_KEYS.walletAddress, address);

      setSessionToken(verified.sessionToken);
      setSessionExpiresAt(verified.sessionExpiresAt);
      setUserId(verified.userId);
      setSignedInAddress(address);

      await loadMerchantsForToken(verified.sessionToken);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ACCOUNT_INACTIVE') {
        clearStoredSession();
        setAccountSuspended(true);
        setSignInError('Your account has been suspended. Contact support for assistance.');
      } else {
        setSignInError(getFriendlyErrorMessage(err));
      }
      return false;
    } finally {
      setIsSigningIn(false);
    }
  }, [loadMerchantsForToken, publicKey, signMessage]);

  const signOut = useCallback(async () => {
    const token = sessionToken;
    clearStoredSession();
    setSessionToken(null);
    setSessionExpiresAt(null);
    setUserId(null);
    setSignedInAddress(null);
    setMerchants([]);
    setActiveMerchantIdState(null);
    setSignInError(null);
    setAccountSuspended(false);

    if (token) {
      try {
        await postAuthLogout(token);
      } catch {
        // Session already cleared locally; server revocation failure shouldn't trap user
      }
    }

    try {
      await disconnect();
    } catch {
      // Wallet adapter may already be disconnected
    }

    router.push('/');
  }, [disconnect, router, sessionToken]);

  const activeMerchant = merchants.find((m) => m.id === activeMerchantId) ?? merchants[0] ?? null;

  return (
    <AuthContext.Provider
      value={{
        isHydrated,
        sessionToken,
        sessionExpiresAt,
        userId,
        signedInAddress,
        merchants,
        activeMerchant,
        isLoadingMerchants,
        merchantsError,
        isSigningIn,
        signInError,
        accountSuspended,
        isAuthenticated: Boolean(sessionToken),
        signIn,
        signOut,
        refreshMerchants,
        setActiveMerchantId,
        clearSignInError: () => setSignInError(null),
        resetSuspendedState: () => setAccountSuspended(false),
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside <AuthProvider>');
  }
  return ctx;
}

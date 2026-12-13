'use client';

import {
  BaseMessageSignerWalletAdapter,
  type WalletName,
  WalletError,
  WalletReadyState,
  WalletNotConnectedError,
  WalletNotReadyError,
  type SendTransactionOptions,
} from '@solana/wallet-adapter-base';
import {
  PublicKey,
  type Connection,
  type Transaction,
  type TransactionSignature,
  type TransactionVersion,
  type VersionedTransaction,
} from '@solana/web3.js';

export const OKXWalletName = 'OKX Wallet' as WalletName<'OKX Wallet'>;

interface OKXProviderPublicKey {
  toBase58(): string;
  toString(): string;
}

interface OKXSolanaProvider {
  publicKey?: OKXProviderPublicKey | null;
  isConnected?: boolean;
  isOKXWallet?: boolean;
  connect(opts?: { onlyIfTrusted?: boolean }): Promise<{ publicKey?: OKXProviderPublicKey }>;
  disconnect(): Promise<void>;
  signMessage(
    message: Uint8Array,
    display?: 'utf8' | 'hex',
  ): Promise<{ signature: Uint8Array } | Uint8Array>;
  signTransaction<T extends Transaction | VersionedTransaction>(transaction: T): Promise<T>;
  signAllTransactions?<T extends Transaction | VersionedTransaction>(transactions: T[]): Promise<T[]>;
  on(event: string, handler: (...args: unknown[]) => void): void;
  off?(event: string, handler: (...args: unknown[]) => void): void;
  removeListener?(event: string, handler: (...args: unknown[]) => void): void;
}

function getOKXProvider(): OKXSolanaProvider | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    okxwallet?: { solana?: OKXSolanaProvider } | OKXSolanaProvider;
  };
  const okx = w.okxwallet;
  if (!okx) return null;
  const viaSolana = (okx as { solana?: OKXSolanaProvider }).solana;
  if (viaSolana && typeof viaSolana.connect === 'function') return viaSolana;
  if (typeof (okx as OKXSolanaProvider).connect === 'function') {
    return okx as OKXSolanaProvider;
  }
  return null;
}

const OKX_ICON =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMDAgMTAwIj48cmVjdCB3aWR0aD0iMTAwIiBoZWlnaHQ9IjEwMCIgcng9IjIyIiBmaWxsPSIjMDAwIi8+PHRleHQgeD0iNTAiIHk9IjUyIiBkb21pbmFudC1iYXNlbGluZT0ibWlkZGxlIiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBmb250LWZhbWlseT0iQXJpYWwsc2Fucy1zZXJpZiIgZm9udC1zaXplPSIzMiIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iI2ZmZiI+T0tYPC90ZXh0Pjwvc3ZnPg==';

export class OKXWalletAdapter extends BaseMessageSignerWalletAdapter {
  name = OKXWalletName;
  url = 'https://www.okx.com/web3';
  icon = OKX_ICON;
  supportedTransactionVersions: ReadonlySet<TransactionVersion> = new Set<TransactionVersion>([
    'legacy',
    0,
  ]);

  private _connecting = false;
  private _publicKey: PublicKey | null = null;
  private _wallet: OKXSolanaProvider | null = null;

  get publicKey(): PublicKey | null {
    return this._publicKey;
  }

  get connecting(): boolean {
    return this._connecting;
  }

  get readyState(): WalletReadyState {
    if (typeof window === 'undefined') return WalletReadyState.Unsupported;
    return getOKXProvider() ? WalletReadyState.Installed : WalletReadyState.NotDetected;
  }

  async connect(): Promise<void> {
    if (this.connected || this.connecting) return;
    const provider = getOKXProvider();
    if (!provider) throw new WalletNotReadyError();

    this._connecting = true;
    this._wallet = provider;

    try {
      const result = await provider.connect();
      const pubkey = result?.publicKey ?? provider.publicKey;
      if (!pubkey) {
        throw new WalletError('OKX Wallet did not return a public key');
      }
      this._publicKey = new PublicKey(pubkey.toBase58());

      provider.on('disconnect', this._onDisconnect);
      provider.on('accountChanged', this._onAccountChanged);

      this.emit('connect', this._publicKey);
    } catch (err) {
      const walletError = err instanceof Error ? err : new Error(String(err));
      this.emit('error', new WalletError(walletError.message));
      throw walletError;
    } finally {
      this._connecting = false;
    }
  }

  async disconnect(): Promise<void> {
    const provider = this._wallet ?? getOKXProvider();
    if (provider) {
      try {
        await provider.disconnect();
      } catch {
        // ignore
      }
      const off = provider.off ?? provider.removeListener;
      off?.('disconnect', this._onDisconnect);
      off?.('accountChanged', this._onAccountChanged);
    }
    this._wallet = null;
    this._publicKey = null;
    this.emit('disconnect');
  }

  async signMessage(message: Uint8Array): Promise<Uint8Array> {
    const provider = this._wallet ?? getOKXProvider();
    if (!provider) throw new WalletNotConnectedError();
    const result = await provider.signMessage(message, 'utf8');
    return result instanceof Uint8Array ? result : result.signature;
  }

  async signTransaction<T extends Transaction | VersionedTransaction>(
    transaction: T,
  ): Promise<T> {
    const provider = this._wallet ?? getOKXProvider();
    if (!provider) throw new WalletNotConnectedError();
    return provider.signTransaction(transaction);
  }

  async signAllTransactions<T extends Transaction | VersionedTransaction>(
    transactions: T[],
  ): Promise<T[]> {
    const provider = this._wallet ?? getOKXProvider();
    if (!provider) throw new WalletNotConnectedError();
    if (provider.signAllTransactions) {
      return provider.signAllTransactions(transactions);
    }
    const signed: T[] = [];
    for (const tx of transactions) signed.push(await provider.signTransaction(tx));
    return signed;
  }

  async sendTransaction<T extends Transaction | VersionedTransaction>(
    transaction: T,
    connection: Connection,
    options: SendTransactionOptions = {},
  ): Promise<TransactionSignature> {
    const signedTransaction = await this.signTransaction(transaction);
    return connection.sendRawTransaction(signedTransaction.serialize(), options);
  }

  private _onDisconnect = (): void => {
    this._wallet = null;
    this._publicKey = null;
    this.emit('disconnect');
  };

  private _onAccountChanged = (...args: unknown[]): void => {
    const publicKey = args[0] as OKXProviderPublicKey | undefined;
    if (!publicKey) {
      this._publicKey = null;
      this.emit('disconnect');
      return;
    }
    this._publicKey = new PublicKey(publicKey.toBase58());
    this.emit('connect', this._publicKey);
  };
}
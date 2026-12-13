import { NoopSolanaRpc } from './rpc-stub.js';
import type {
  CommitmentLevel,
  ParsedTransaction,
  SignatureStatus,
} from './types.js';

/**
 * Deterministic RPC for tests. Returns caller-supplied blockhashes,
 * statuses, and parsed transactions without touching the network.
 *
 * `sendRawTransaction` records broadcast attempts in `sentTransactions`
 * and returns a synthesized signature (or throws if `broadcastError` is
 * configured).
 *
 * `getTransaction` returns whatever was passed to `setParsedTransaction`
 * for a given signature (or null if none configured) — that's how tests
 * simulate a finalized on-chain transaction.
 */
export class FixtureSolanaRpc extends NoopSolanaRpc {
  public readonly sentTransactions: string[] = [];
  public broadcastError: Error | null = null;
  public readonly lookupTableCalls: string[] = [];
  private readonly lookupTables = new Map<string, readonly string[]>();
  private readonly accountExists = new Map<string, boolean>();

  private readonly parsedTransactions = new Map<string, ParsedTransaction>();

  constructor(
    private readonly blockhash: {
      blockhash: string;
      lastValidBlockHeight: number;
    },
    private readonly statuses: Map<string, SignatureStatus> = new Map(),
  ) {
    super();
  }

  /** Register a finalized on-chain transaction for `getTransaction`. */
  setParsedTransaction(signature: string, tx: ParsedTransaction): void {
    this.parsedTransactions.set(signature, tx);
  }

  /** Remove a registered transaction (or clear all if no arg). */
  clearParsedTransactions(signature?: string): void {
    if (signature === undefined) {
      this.parsedTransactions.clear();
    } else {
      this.parsedTransactions.delete(signature);
    }
  }

  /** AUD-003: register an Address Lookup Table's contents. */
  setAddressLookupTable(address: string, addresses: readonly string[]): void {
    this.lookupTables.set(address, addresses);
  }

  /** AUD-005: control what getAccountExists returns for a given address. */
  setAccountExists(address: string, exists: boolean): void {
    this.accountExists.set(address, exists);
  }

  /** Clear all accountExists overrides. */
  clearAccountExists(): void {
    this.accountExists.clear();
  }

  /** Clear all registered ALT contents + recorded fetch attempts. */
  clearAddressLookupTables(): void {
    this.lookupTables.clear();
    this.lookupTableCalls.length = 0;
  }

  override async getLatestBlockhash(_args?: {
    commitment?: CommitmentLevel;
  }): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    return this.blockhash;
  }

  override async getSignatureStatuses(
    signatures: string[],
  ): Promise<(SignatureStatus | null)[]> {
    return signatures.map((sig) => this.statuses.get(sig) ?? null);
  }

  override async getAccountExists(address: string): Promise<boolean | null> {
    return this.accountExists.get(address) ?? null;
  }

  override async getAddressLookupTable(
    address: string,
  ): Promise<readonly string[] | null> {
    this.lookupTableCalls.push(address);
    return this.lookupTables.get(address) ?? null;
  }

  override async getTransaction(args: {
    signature: string;
    commitment?: CommitmentLevel;
  }): Promise<ParsedTransaction | null> {
    return this.parsedTransactions.get(args.signature) ?? null;
  }

  override async sendRawTransaction(args: {
    signedTransactionBase64: string;
    commitment?: CommitmentLevel;
  }): Promise<{ signature: string }> {
    if (this.broadcastError) throw this.broadcastError;
    this.sentTransactions.push(args.signedTransactionBase64);
    return { signature: 'fixture_signature' };
  }
}
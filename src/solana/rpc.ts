import type {
  CommitmentLevel,
  ParsedTransaction,
  SignatureStatus,
  SolanaCluster,
} from './types.js';

/**
 * Provider-independent Solana RPC surface.
 *
 * `sendRawTransaction` broadcasts a customer-signed transaction. It is a
 * **live-value operation** and is only wired when ENABLE_LIVE_SUBMISSION
 * is true AND the RPC adapter is a real one. `NoopSolanaRpc` (the default)
 * throws on it. Phase 8b introduces this method; Phase 8c adds
 * reconciliation (fetching finalized state to verify what was broadcast).
 *
 * Contract for null-returning methods:
 *   - getAccountExists:  true = present, false = absent, null = unknown
 *   - getTransaction:    null = signature not found at the requested commitment
 *
 * `getTransaction` defaults to `finalized`. TV-009 requires finalized
 * transactions for payment completion (ADR-019).
 */
export interface SolanaRpc {
  readonly cluster: SolanaCluster;
  getAccountExists(address: string): Promise<boolean | null>;
  /**
   * AUD-003: resolve the account list held in an Address Lookup Table.
   * Returns null if the account does not exist, is not an ALT, or the
   * RPC cannot be reached — callers fall back to uncompressed messages.
   */
  getAddressLookupTable(address: string): Promise<readonly string[] | null>;
  getTransaction(args: {
    signature: string;
    commitment?: CommitmentLevel;
  }): Promise<ParsedTransaction | null>;
  getSignatureStatuses(
    signatures: string[],
  ): Promise<(SignatureStatus | null)[]>;
  getLatestBlockhash(args?: {
    commitment?: CommitmentLevel;
  }): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  /**
   * Broadcast a signed transaction (base64-encoded wire format).
   *
   * The signature is deterministic from the customer's key + message, so
   * the caller already has it. This method returns the same signature
   * from the RPC's perspective (useful for logging / cross-check).
   *
   * Throws when broadcast fails. The caller MUST treat a thrown error as
   * "submission uncertain" (ADR-020), NOT as proof of failure.
   */
  sendRawTransaction(args: {
    signedTransactionBase64: string;
    commitment?: CommitmentLevel;
  }): Promise<{ signature: string }>;
}
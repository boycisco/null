import type { SolanaRpc } from './rpc.js';
import type {
  CommitmentLevel,
  ParsedTransaction,
  SignatureStatus,
  SolanaCluster,
} from './types.js';

/**
 * Default RPC used by `buildApp` and tests that do not need real chain
 * data. Every method that would hit the network throws — a caller that
 * reaches one of these is a configuration error, not a missing feature.
 *
 * `getAccountExists` returns `null` (= unknown) so callers that treat
 * `null` as "cannot verify" behave correctly without a live RPC.
 */
export class NoopSolanaRpc implements SolanaRpc {
  readonly cluster: SolanaCluster = 'mainnet-beta';

  async getAccountExists(_address: string): Promise<boolean | null> {
    return null;
  }

  async getAddressLookupTable(
    _address: string,
  ): Promise<readonly string[] | null> {
    // No live RPC → we cannot resolve lookup table contents. Return null
    // so the builder falls back to uncompressed (still-compilable) messages.
    return null;
  }

  async getTransaction(_args: {
    signature: string;
    commitment?: CommitmentLevel;
  }): Promise<ParsedTransaction | null> {
    throw new Error('NoopSolanaRpc.getTransaction: not implemented (Phase 8)');
  }

  async getSignatureStatuses(
    _signatures: string[],
  ): Promise<(SignatureStatus | null)[]> {
    throw new Error(
      'NoopSolanaRpc.getSignatureStatuses: not implemented (Phase 8)',
    );
  }

  async getLatestBlockhash(_args?: {
    commitment?: CommitmentLevel;
  }): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    throw new Error(
      'NoopSolanaRpc.getLatestBlockhash: not implemented (Phase 8)',
    );
  }

  async sendRawTransaction(_args: {
    signedTransactionBase64: string;
    commitment?: CommitmentLevel;
  }): Promise<{ signature: string }> {
    throw new Error(
      'NoopSolanaRpc.sendRawTransaction: live submission disabled. ' +
        'Set ENABLE_LIVE_SUBMISSION=true and configure a real RPC adapter.',
    );
  }
}
import { createSolanaRpc, type Rpc, type SolanaRpcApi } from '@solana/kit';
import type { SolanaRpc } from './rpc.js';
import type {
  CommitmentLevel,
  ParsedTransaction,
  SignatureStatus,
  SolanaCluster,
} from './types.js';
import { transformParsedTransaction } from './transform.js';

/**
 * Real Solana RPC adapter.
 *
 * `getTransaction` deliberately bypasses Kit v8 and calls the raw JSON-RPC
 * endpoint via `fetch`. Reason: Kit brands `slot` as `bigint`, our
 * `transformParsedTransaction` expects the raw JSON-RPC shape (`slot` is
 * `number`). Using raw fetch keeps the transform contract stable and
 * avoids per-field type juggling.
 */
export class Web3JsSolanaRpc implements SolanaRpc {
  readonly cluster: SolanaCluster;
  private readonly rpc: Rpc<SolanaRpcApi>;
  private readonly endpoint: string;

  constructor(args: { cluster: SolanaCluster; endpoint: string }) {
    this.cluster = args.cluster;
    this.rpc = createSolanaRpc(args.endpoint);
    this.endpoint = args.endpoint;
  }

  async getAccountExists(address: string): Promise<boolean | null> {
    try {
      const res = await this.rpc
        .getAccountInfo(address as never, { encoding: 'base64' })
        .send();
      return res.value != null;
    } catch {
      return null;
    }
  }

  async getAddressLookupTable(
    addressStr: string,
  ): Promise<readonly string[] | null> {
    // Raw fetch mirrors getTransaction's approach: avoid Kit's strict
    // typing of jsonParsed payloads and read the fields we need directly.
    let res: Response;
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // AUD-022: bounded timeout so a hung RPC endpoint cannot stall
        // the /prepare swap path indefinitely.
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getAccountInfo',
          params: [
            addressStr,
            { encoding: 'jsonParsed', commitment: 'confirmed' },
          ],
        }),
      });
    } catch {
      return null;
    }
    if (!res.ok) return null;
    const json = (await res.json()) as {
      result?: unknown;
      error?: { message: string };
    };
    if (json.error) return null;
    const value = (json.result as { value?: unknown } | null)?.value as
      | { data?: { parsed?: { info?: { addresses?: unknown[] } } } }
      | null
      | undefined;
    const addrs = value?.data?.parsed?.info?.addresses;
    if (!Array.isArray(addrs)) return null;
    return addrs.map(String);
  }

  async getTransaction(args: {
    signature: string;
    commitment?: CommitmentLevel;
  }): Promise<ParsedTransaction | null> {
    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // AUD-022: bounded timeout so a hung RPC endpoint cannot stall the
      // reconciliation worker loop or block HTTP requests indefinitely.
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTransaction',
        params: [
          args.signature,
          {
            encoding: 'jsonParsed',
            commitment: args.commitment ?? 'finalized',
            maxSupportedTransactionVersion: 0,
          },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from getTransaction`);
    }
    const json = (await res.json()) as {
      result?: unknown | null;
      error?: { message: string };
    };
    if (json.error) {
      throw new Error(`getTransaction RPC error: ${json.error.message}`);
    }
    if (json.result === null || json.result === undefined) return null;
    return transformParsedTransaction(json.result, args.signature);
  }

  async getSignatureStatuses(
    signatures: string[],
  ): Promise<(SignatureStatus | null)[]> {
    const res = await this.rpc
      .getSignatureStatuses(signatures as never[], {
        searchTransactionHistory: true,
      })
      .send();
    return res.value.map((status) => {
      if (!status) return null;
      return {
        slot: Number(status.slot),
        confirmations:
          status.confirmations !== null ? Number(status.confirmations) : null,
        err: status.err,
        confirmationStatus: status.confirmationStatus ?? undefined,
      };
    });
  }

  async getLatestBlockhash(args?: {
    commitment?: CommitmentLevel;
  }): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    const res = await this.rpc
      .getLatestBlockhash({ commitment: args?.commitment ?? 'confirmed' })
      .send();
    return {
      blockhash: res.value.blockhash as string,
      lastValidBlockHeight: Number(res.value.lastValidBlockHeight),
    };
  }

  async sendRawTransaction(args: {
    signedTransactionBase64: string;
    commitment?: CommitmentLevel;
  }): Promise<{ signature: string }> {
    const sig = await this.rpc
      .sendTransaction(args.signedTransactionBase64 as never, {
        encoding: 'base64',
        preflightCommitment: args.commitment ?? 'confirmed',
      })
      .send();
    return { signature: sig as string };
  }
}
/**
 * Solana primitives owned by null. We do not re-export types from
 * @solana/web3.js — that package is a rewrite in progress (v3) and its
 * internal shapes are not a stable contract. Anything crossing the
 * Solana boundary is validated structurally by `transformParsedTransaction`.
 */

export type SolanaCluster = 'mainnet-beta' | 'devnet';

export type CommitmentLevel = 'processed' | 'confirmed' | 'finalized';

export interface ParsedInstructionData {
  type: string;
  info: Record<string, unknown>;
}

export interface ParsedInstruction {
  programId: string;
  program?: string;
  accounts: string[];
  data: string;
  parsed?: ParsedInstructionData;
}

export interface ParsedInnerInstruction extends ParsedInstruction {
  outerIndex: number;
  innerIndex: number;
}

/**
 * One entry from `meta.postTokenBalances` or `meta.preTokenBalances`.
 * `accountIndex` indexes into the flattened `accountKeys` list (which
 * includes v0 loaded addresses).
 */
export interface TokenBalance {
  accountIndex: number;
  mint: string;
  owner: string | null;
  /** Raw token amount as a decimal string. */
  amount: string;
  decimals: number;
}

export interface ParsedTransaction {
  signature: string;
  slot: number;
  blockTime: number | null;
  /** JSON-RPC `meta.err` — null on success, structured error otherwise. */
  err: unknown | null;
  instructions: ParsedInstruction[];
  innerInstructions: ParsedInnerInstruction[];
  /**
   * Flattened account keys in index order. For v0 transactions with
   * address lookup tables, `loadedAddresses.{writable,readonly}` are
   * appended after `message.accountKeys`. `TokenBalance.accountIndex`
   * indexes into this list.
   */
  accountKeys: string[];
  preTokenBalances: TokenBalance[];
  postTokenBalances: TokenBalance[];
}

export interface SignatureStatus {
  slot: number;
  confirmations: number | null;
  err: unknown | null;
  confirmationStatus: CommitmentLevel | undefined;
}
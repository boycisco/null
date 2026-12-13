import type { ParsedInstruction, ParsedTransaction } from './types.js';

/** Legacy SPL Token program. */
export const SPL_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

/** SPL Token-2022 program. */
export const SPL_TOKEN_2022_PROGRAM =
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

const SPL_TOKEN_PROGRAMS = new Set([
  SPL_TOKEN_PROGRAM,
  SPL_TOKEN_2022_PROGRAM,
]);

export interface SplTransfer {
  programId: string;
  instructionType: 'transfer' | 'transferChecked';
  /** Source token account. */
  source: string;
  /** Destination token account. */
  destination: string;
  /** Wallet that signed as the transfer authority (or null if absent). */
  authority: string | null;
  /**
   * Mint address. `transferChecked` carries it inline; `transfer` does not.
   * Verification (Phase 7b) requires a non-null mint — for unchecked
   * transfers the mint must be resolved from post-token balances and the
   * caller must supply the expected mint explicitly.
   */
  mint: string | null;
  amountRaw: bigint;
}

/**
 * Extract every SPL transfer (checked or unchecked) from a parsed
 * transaction. Both top-level and inner instructions are inspected.
 *
 * Filters by program ID (legacy + Token-2022). Skips non-SPL programs,
 * non-transfer SPL instructions, and malformed instructions.
 *
 * Returns transfers in on-chain order: top-level first, then inner
 * instructions grouped by outer-instruction index.
 */
export function extractSplTransfers(tx: ParsedTransaction): SplTransfer[] {
  const out: SplTransfer[] = [];
  for (const ix of tx.instructions) {
    const t = tryExtract(ix);
    if (t) out.push(t);
  }
  // innerInstructions already preserve outer-then-inner order
  for (const ix of tx.innerInstructions) {
    const t = tryExtract(ix);
    if (t) out.push(t);
  }
  return out;
}

function tryExtract(ix: ParsedInstruction): SplTransfer | null {
  if (!SPL_TOKEN_PROGRAMS.has(ix.programId)) return null;
  if (!ix.parsed) return null;
  if (ix.parsed.type === 'transferChecked') return parseTransferChecked(ix);
  if (ix.parsed.type === 'transfer') return parseTransferUnchecked(ix);
  return null;
}

function parseTransferChecked(ix: ParsedInstruction): SplTransfer | null {
  const info = ix.parsed?.info ?? {};
  const source = typeof info.source === 'string' ? info.source : null;
  const destination =
    typeof info.destination === 'string' ? info.destination : null;
  const mint = typeof info.mint === 'string' ? info.mint : null;
  const authority = typeof info.authority === 'string' ? info.authority : null;
  const tokenAmount = info.tokenAmount;

  if (!source || !destination || !mint) return null;
  if (!tokenAmount || typeof tokenAmount !== 'object') return null;

  const ta = tokenAmount as Record<string, unknown>;
  const amountStr = typeof ta.amount === 'string' ? ta.amount : null;
  if (!amountStr || !/^\d+$/.test(amountStr)) return null;

  return {
    programId: ix.programId,
    instructionType: 'transferChecked',
    source,
    destination,
    authority,
    mint,
    amountRaw: BigInt(amountStr),
  };
}

function parseTransferUnchecked(ix: ParsedInstruction): SplTransfer | null {
  const info = ix.parsed?.info ?? {};
  const source = typeof info.source === 'string' ? info.source : null;
  const destination =
    typeof info.destination === 'string' ? info.destination : null;
  const authority = typeof info.authority === 'string' ? info.authority : null;
  const amountStr = typeof info.amount === 'string' ? info.amount : null;

  if (!source || !destination) return null;
  if (!amountStr || !/^\d+$/.test(amountStr)) return null;

  return {
    programId: ix.programId,
    instructionType: 'transfer',
    source,
    destination,
    authority,
    mint: null,
    amountRaw: BigInt(amountStr),
  };
}
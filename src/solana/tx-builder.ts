import { address, createNoopSigner } from '@solana/kit';
import {
  appendTransactionMessageInstruction,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Instruction,
  AccountRole,
} from '@solana/kit';
import {
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getTransferCheckedInstruction,
} from '@solana-program/token';
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from '@solana-program/compute-budget';
import { assertValidAddress } from './address.js';
import { sha256Hex } from './signed-tx.js';
import type { SolanaRpc } from './rpc.js';
import { deriveAta } from './usdc-account.js';
import { ValidationError } from '../errors.js';
import type { RawInstruction, SwapInstructions } from '../swaps/types.js';

export interface DirectTransferPlan {
  messageBase64: string;
  messageHash: string;
  summary: {
    from: string;
    merchantWallet: string;
    toAta: string;
    mint: string;
    amountRaw: string;
    decimals: number;
    feePayer: string;
    recentBlockhash: string;
    lastValidBlockHeight: number;
    network: string;
    ataCreatePayer: string | null;
    ataCreateRentLamports: number | null;
  };
}

export async function buildDirectUsdcTransferPlan(args: {
  customerWallet: string;
  merchantWallet: string;
  usdcMint: string;
  amountRaw: bigint;
  decimals: number;
  network: 'mainnet-beta' | 'devnet';
  rpc: SolanaRpc;
  includeAtaCreate?: boolean;
  /**
   * AUD-011: payment reference pubkey. When supplied, a Memo instruction is
   * prepended with this pubkey as a read-only account, so external systems
   * can find this tx via getSignaturesForAddress(reference).
   */
  referenceAddress?: string;
}): Promise<DirectTransferPlan> {
  assertValidAddress(args.customerWallet, 'customer wallet');
  assertValidAddress(args.merchantWallet, 'merchant wallet');
  assertValidAddress(args.usdcMint, 'usdc mint');

  if (args.amountRaw <= 0n) throw new Error(`amountRaw must be positive`);
  if (!Number.isInteger(args.decimals) || args.decimals < 0) throw new Error(`invalid decimals`);

  const customerAta = await deriveAta({ mint: args.usdcMint, owner: args.customerWallet });
  const merchantAta = await deriveAta({ mint: args.usdcMint, owner: args.merchantWallet });

  const { blockhash, lastValidBlockHeight } = await args.rpc.getLatestBlockhash({ commitment: 'confirmed' });

  const priorityFeeIxs = [
    getSetComputeUnitLimitInstruction({ units: 50_000 }),
    getSetComputeUnitPriceInstruction({ microLamports: 10_000n }),
  ];

  const transferIx = getTransferCheckedInstruction({
    source: address(customerAta),
    mint: address(args.usdcMint),
    destination: address(merchantAta),
    authority: address(args.customerWallet),
    amount: args.amountRaw,
    decimals: args.decimals,
  });

  const includeAtaCreate = args.includeAtaCreate ?? false;
  const createAtaIx = includeAtaCreate
    ? await getCreateAssociatedTokenIdempotentInstructionAsync({
        payer: createNoopSigner(address(args.customerWallet)),
        owner: address(args.merchantWallet),
        mint: address(args.usdcMint),
      })
    : null;

  const baseMessage = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(args.customerWallet), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: blockhash as never, lastValidBlockHeight: BigInt(lastValidBlockHeight) },
        m,
      ),
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let message: any = baseMessage;
  for (const ix of priorityFeeIxs) message = appendTransactionMessageInstruction(ix, message);
  if (createAtaIx) message = appendTransactionMessageInstruction(createAtaIx, message);
  message = appendTransactionMessageInstruction(transferIx, message);

  // AUD-011 FIX (2026-12-11): the previous Memo instruction failed on-chain
  // with `MissingRequiredSignature` because the Solana Memo program
  // requires ALL accounts in its account list to be signers. A payment
  // reference is intentionally a read-only non-signer, so Memo is the
  // wrong carrier. Use a no-op System Program `transfer(0 lamports)`
  // whose purpose is purely to place the reference in the transaction's
  // accountKeys (so `getSignaturesForAddress(reference)` finds it).
  // System Program's transfer reads accounts[0] and accounts[1] and
  // ignores extras, and a 0-lamport self-transfer is a valid no-op.
  // Verified live against devnet simulation before merging.
  if (args.referenceAddress) {
    assertValidAddress(args.referenceAddress, 'payment reference');
    const noopIx: Instruction = {
      programAddress: address('11111111111111111111111111111111'),
      accounts: [
        { address: address(args.customerWallet), role: AccountRole.WRITABLE_SIGNER },
        { address: address(args.customerWallet), role: AccountRole.WRITABLE },
        { address: address(args.referenceAddress), role: AccountRole.READONLY },
      ],
      // SystemProgram::Transfer { lamports: 0 }: u32 index=2, u64 amount=0
      data: new Uint8Array([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    };
    message = appendTransactionMessageInstruction(noopIx, message);
  }

  const tx = compileTransaction(message);
  const messageBase64 = getBase64EncodedWireTransaction(tx);
  const messageHash = sha256Hex(tx.messageBytes);

  return {
    messageBase64,
    messageHash,
    summary: {
      from: args.customerWallet,
      merchantWallet: args.merchantWallet,
      toAta: merchantAta,
      mint: args.usdcMint,
      amountRaw: args.amountRaw.toString(),
      decimals: args.decimals,
      feePayer: args.customerWallet,
      recentBlockhash: blockhash,
      lastValidBlockHeight,
      network: args.network,
      ataCreatePayer: includeAtaCreate ? args.customerWallet : null,
      ataCreateRentLamports: includeAtaCreate ? 2_039_280 : null,
    },
  };
}

// =============================================================================
// Swap Transaction Builder
// =============================================================================

/**
 * Convert our internal `RawInstruction` (from the Swap Provider) into
 * Kit's `Instruction` format.
 */
function rawToKitInstruction(raw: RawInstruction): Instruction {
  return {
    programAddress: address(raw.programId),
    accounts: raw.accounts.map((a) => ({
      address: address(a.pubkey),
      role: a.isSigner
        ? a.isWritable
          ? AccountRole.WRITABLE_SIGNER
          : AccountRole.READONLY_SIGNER
        : a.isWritable
          ? AccountRole.WRITABLE
          : AccountRole.READONLY,
    })),
    data: new Uint8Array(Buffer.from(raw.data, 'base64')),
  };
}

export interface SwapTransactionPlan {
  messageBase64: string;
  messageHash: string;
  summary: {
    from: string;
    inputMint: string;
    outputMint: string;
    inputAmountRaw: string;
    minimumOutputRaw: string;
    feePayer: string;
    recentBlockhash: string;
    lastValidBlockHeight: number;
  };
}

/**
 * Build an UNSIGNED v0 Solana transaction message for a swap.
 *
 * Takes Jupiter's raw instructions (compute budget, setup, swap, cleanup)
 * and stitches them together with our own priority fees.
 */
const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';
const DISCRIMINATOR_SET_COMPUTE_UNIT_LIMIT = 2;
const DISCRIMINATOR_SET_COMPUTE_UNIT_PRICE = 3;

/**
 * Identify ComputeBudget instruction type from its wire data.
 * Returns null when the instruction is not a ComputeBudget program call.
 */
function getComputeBudgetDiscriminator(raw: RawInstruction): number | null {
  if (raw.programId !== COMPUTE_BUDGET_PROGRAM_ID) return null;
  try {
    const bytes = Buffer.from(raw.data, 'base64');
    return bytes.length > 0 ? bytes[0]! : null;
  } catch {
    return null;
  }
}

/**
 * Build an UNSIGNED v0 Solana transaction message for a swap.
 *
 * Takes Jupiter's raw instructions (compute budget, setup, swap, cleanup)
 * and stitches them together.
 *
 * AUD-004: ComputeBudget instructions are deduplicated by type — at most
 * one SetComputeUnitLimit and one SetComputeUnitPrice survive in the
 * compiled transaction. Solana rejects duplicates with DuplicateInstruction.
 *
 * Priority:
 *   1. Prefer Jupiter's provider-supplied ComputeBudget instructions when
 *      present (route-aware, matches dynamicComputeUnitLimit=true).
 *   2. Fall back to our own conservative defaults only for the types the
 *      provider did not supply.
 */
export async function buildSwapTransactionPlan(args: {
  customerWallet: string;
  inputMint: string;
  outputMint: string;
  inputAmountRaw: bigint;
  minimumOutputRaw: bigint;
  swapInstructions: SwapInstructions;
  rpc: SolanaRpc;
  /**
   * AUD-005: merchant settlement wallet. When provided, the builder:
   *   - validates the merchant USDC ATA appears in the swap instructions
   *     (fail-fast before the customer signs)
   *   - optionally prepends CreateAssociatedTokenIdempotent for the
   *     merchant ATA when `includeAtaCreate` is true
   */
  merchantWallet?: string;
  includeAtaCreate?: boolean;
  /**
   * AUD-011: payment reference pubkey. When supplied, a Memo instruction is
   * prepended with this pubkey as a read-only account, so external systems
   * can find this tx via getSignaturesForAddress(reference).
   */
  referenceAddress?: string;
}): Promise<SwapTransactionPlan> {
  assertValidAddress(args.customerWallet, 'customer wallet');
  assertValidAddress(args.inputMint, 'input mint');
  assertValidAddress(args.outputMint, 'output mint');

  const { blockhash, lastValidBlockHeight } = await args.rpc.getLatestBlockhash({ commitment: 'confirmed' });

  const baseMessage = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(args.customerWallet), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: blockhash as never, lastValidBlockHeight: BigInt(lastValidBlockHeight) },
        m,
      ),
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let message: any = baseMessage;

  // ---- 0. AUD-005: derive + validate merchant destination ----
  let merchantAta: string | null = null;
  if (args.merchantWallet) {
    assertValidAddress(args.merchantWallet, 'merchant wallet');
    merchantAta = await deriveAta({
      mint: args.outputMint,
      owner: args.merchantWallet,
    });

    // Fail fast if Jupiter's instructions do not reference the merchant ATA.
    // Pre-fix, an attacker-controlled or misconfigured provider response
    // could route USDC to an unrelated account, and the customer would sign
    // a transaction that silently pays someone else.
    const allPubkeys = new Set<string>();
    const collect = (ix: RawInstruction): void => {
      for (const acct of ix.accounts) allPubkeys.add(acct.pubkey);
    };
    for (const ix of args.swapInstructions.setupInstructions) collect(ix);
    collect(args.swapInstructions.swapInstruction);
    for (const ix of args.swapInstructions.otherInstructions) collect(ix);
    if (args.swapInstructions.cleanupInstruction) {
      collect(args.swapInstructions.cleanupInstruction);
    }
    if (!allPubkeys.has(merchantAta)) {
      throw new ValidationError(
        `swap instructions do not reference merchant USDC ATA ${merchantAta}`,
        'INVALID_SWAP_INSTRUCTIONS',
      );
    }
  }


  // ---- 1. Classify provider ComputeBudget instructions ----
  const providerCBIxs = args.swapInstructions.computeBudgetInstructions;
  let providerHasLimit = false;
  let providerHasPrice = false;
  let providerLimitIdx = -1;
  let providerPriceIdx = -1;
  for (let i = 0; i < providerCBIxs.length; i++) {
    const disc = getComputeBudgetDiscriminator(providerCBIxs[i]!);
    if (disc === DISCRIMINATOR_SET_COMPUTE_UNIT_LIMIT && !providerHasLimit) {
      providerHasLimit = true;
      providerLimitIdx = i;
    } else if (disc === DISCRIMINATOR_SET_COMPUTE_UNIT_PRICE && !providerHasPrice) {
      providerHasPrice = true;
      providerPriceIdx = i;
    }
  }

  // ---- 2. Add our fallback defaults only for types the provider omitted ----
  if (!providerHasLimit) {
    message = appendTransactionMessageInstruction(
      getSetComputeUnitLimitInstruction({ units: 400_000 }),
      message,
    );
  }
  if (!providerHasPrice) {
    message = appendTransactionMessageInstruction(
      getSetComputeUnitPriceInstruction({ microLamports: 10_000n }),
      message,
    );
  }

  // ---- 3. Append provider ComputeBudget instructions, deduped by type ----
  // Keep only the first limit and first price; preserve any other CB instruction verbatim.
  for (let i = 0; i < providerCBIxs.length; i++) {
    const disc = getComputeBudgetDiscriminator(providerCBIxs[i]!);
    if (disc === DISCRIMINATOR_SET_COMPUTE_UNIT_LIMIT && i !== providerLimitIdx) continue;
    if (disc === DISCRIMINATOR_SET_COMPUTE_UNIT_PRICE && i !== providerPriceIdx) continue;
    message = appendTransactionMessageInstruction(rawToKitInstruction(providerCBIxs[i]!), message);
  }

  // ---- 3b. AUD-005: prepend idempotent merchant ATA create ----
  // When the merchant's USDC ATA may not exist yet, we prepend the
  // idempotent create instruction (payer = customer). It's a no-op if the
  // ATA already exists, so passing includeAtaCreate=true is always safe.
  if (args.merchantWallet && args.includeAtaCreate && merchantAta) {
    const createIx = await getCreateAssociatedTokenIdempotentInstructionAsync({
      payer: createNoopSigner(address(args.customerWallet)),
      owner: address(args.merchantWallet),
      mint: address(args.outputMint),
    });
    message = appendTransactionMessageInstruction(createIx, message);
  }


  // ---- 4. Provider setup (e.g., ATA create for wSOL if needed) ----
  for (const ix of args.swapInstructions.setupInstructions) {
    message = appendTransactionMessageInstruction(rawToKitInstruction(ix), message);
  }

  // ---- 5. The actual swap ----
  message = appendTransactionMessageInstruction(rawToKitInstruction(args.swapInstructions.swapInstruction), message);

  // ---- 6. Cleanup (e.g., closing wSOL account) ----
  if (args.swapInstructions.cleanupInstruction) {
    message = appendTransactionMessageInstruction(rawToKitInstruction(args.swapInstructions.cleanupInstruction), message);
  }

  // ---- 7. Other provider instructions ----
  for (const ix of args.swapInstructions.otherInstructions) {
    message = appendTransactionMessageInstruction(rawToKitInstruction(ix), message);
  }

  // ---- 8. AUD-003: Address Lookup Table compression ----
  // Real Jupiter mainnet routes reference dozens of accounts; without ALT
  // compression the v0 transaction exceeds Solana's 1232-byte packet limit
  // and fails to compile. The builder owns the RPC, so ALT contents are
  // resolved here (the swap provider cannot fetch them).
  const altAddresses = args.swapInstructions.addressLookupTableAddresses ?? [];
  if (altAddresses.length > 0) {
    const lookupContents: Record<string, readonly string[]> = {};
    for (const altAddr of altAddresses) {
      const contents = await args.rpc.getAddressLookupTable(altAddr);
      if (contents !== null && contents.length > 0) {
        lookupContents[altAddr] = contents;
      }
    }
    if (Object.keys(lookupContents).length > 0) {
      // Cast required: Kit's AddressesByLookupTableAddress uses the
      // Address<> nominal type; our strings are runtime-identical.
      message = compressTransactionMessageUsingAddressLookupTables(
        message,
        lookupContents as never,
      );
    }
  }

  // ---- 8. AUD-011: payment reference (AUD-011 FIX 2026-12-11) ----
  // See direct-path comment for rationale. Same bug, same fix:
  // System Program no-op self-transfer carries the reference without
  // requiring a signature.
  if (args.referenceAddress) {
    assertValidAddress(args.referenceAddress, 'payment reference');
    const noopIx: Instruction = {
      programAddress: address('11111111111111111111111111111111'),
      accounts: [
        { address: address(args.customerWallet), role: AccountRole.WRITABLE_SIGNER },
        { address: address(args.customerWallet), role: AccountRole.WRITABLE },
        { address: address(args.referenceAddress), role: AccountRole.READONLY },
      ],
      data: new Uint8Array([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    };
    message = appendTransactionMessageInstruction(noopIx, message);
  }

  const tx = compileTransaction(message);
  const messageBase64 = getBase64EncodedWireTransaction(tx);
  const messageHash = sha256Hex(tx.messageBytes);

  return {
    messageBase64,
    messageHash,
    summary: {
      from: args.customerWallet,
      inputMint: args.inputMint,
      outputMint: args.outputMint,
      inputAmountRaw: args.inputAmountRaw.toString(),
      minimumOutputRaw: args.minimumOutputRaw.toString(),
      feePayer: args.customerWallet,
      recentBlockhash: blockhash,
      lastValidBlockHeight,
    },
  };
}
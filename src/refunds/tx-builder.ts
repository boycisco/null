import { address, createNoopSigner } from '@solana/kit';
import {
  appendTransactionMessageInstruction,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import {
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getTransferCheckedInstruction,
} from '@solana-program/token';
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import { assertValidAddress } from '../solana/address.js';
import type { SolanaRpc } from '../solana/rpc.js';
import { deriveAta } from '../solana/usdc-account.js';
import { sha256Hex } from '../solana/signed-tx.js';

export interface RefundTransactionPlan {
  messageBase64: string;
  messageHash: string;
  summary: {
    from: string;
    to: string;
    fromAta: string;
    toAta: string;
    mint: string;
    amountRaw: string;
    decimals: number;
    feePayer: string;
    recentBlockhash: string;
    lastValidBlockHeight: number;
    network: string;
    ataCreatePayer: string;
    ataCreateRentLamports: number;
  };
}

/**
 * Build an UNSIGNED v0 Solana transaction for a USDC refund.
 *
 * Structure:
 *   [SetComputeUnitLimit, SetComputeUnitPrice,
 *    CreateAssociatedTokenIdempotent(toAta),
 *    TransferChecked(merchantAta → toAta)]
 *
 * The merchant's settlement wallet pays the fee AND funds the
 * destination ATA rent if it doesn't yet exist. The merchant's wallet
 * is the signer — this is the second signature (per ADR-066 the first
 * was the off-chain authorization).
 */
export async function buildRefundTransactionPlan(args: {
  merchantWallet: string;
  refundDestination: string;
  usdcMint: string;
  amountRaw: bigint;
  decimals: number;
  network: 'mainnet-beta' | 'devnet';
  rpc: SolanaRpc;
}): Promise<RefundTransactionPlan> {
  assertValidAddress(args.merchantWallet, 'merchant wallet');
  assertValidAddress(args.refundDestination, 'refund destination');
  assertValidAddress(args.usdcMint, 'usdc mint');

  if (args.amountRaw <= 0n) {
    throw new Error(`amountRaw must be positive, got ${args.amountRaw}`);
  }

  const fromAta = await deriveAta({
    mint: args.usdcMint,
    owner: args.merchantWallet,
  });
  const toAta = await deriveAta({
    mint: args.usdcMint,
    owner: args.refundDestination,
  });

  const { blockhash, lastValidBlockHeight } = await args.rpc.getLatestBlockhash({
    commitment: 'confirmed',
  });

  // Always include the idempotent ATA-create for the destination. It's a
  // no-op if the destination ATA already exists; otherwise the merchant
  // pays ~0.002 SOL rent so the refund can land.
  const createAtaIx = await getCreateAssociatedTokenIdempotentInstructionAsync({
    payer: createNoopSigner(address(args.merchantWallet)),
    owner: address(args.refundDestination),
    mint: address(args.usdcMint),
  });

  const transferIx = getTransferCheckedInstruction({
    source: address(fromAta),
    mint: address(args.usdcMint),
    destination: address(toAta),
    authority: address(args.merchantWallet),
    amount: args.amountRaw,
    decimals: args.decimals,
  });

  const priorityFeeIxs = [
    getSetComputeUnitLimitInstruction({ units: 50_000 }),
    getSetComputeUnitPriceInstruction({ microLamports: 10_000n }),
  ];

  const baseMessage = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(args.merchantWallet), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: blockhash as never, lastValidBlockHeight: BigInt(lastValidBlockHeight) },
        m,
      ),
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let message: any = baseMessage;
  for (const ix of priorityFeeIxs) message = appendTransactionMessageInstruction(ix, message);
  message = appendTransactionMessageInstruction(createAtaIx, message);
  message = appendTransactionMessageInstruction(transferIx, message);

  const tx = compileTransaction(message);
  const messageBase64 = getBase64EncodedWireTransaction(tx);
  const messageHash = sha256Hex(tx.messageBytes);

  return {
    messageBase64,
    messageHash,
    summary: {
      from: args.merchantWallet,
      to: args.refundDestination,
      fromAta,
      toAta,
      mint: args.usdcMint,
      amountRaw: args.amountRaw.toString(),
      decimals: args.decimals,
      feePayer: args.merchantWallet,
      recentBlockhash: blockhash,
      lastValidBlockHeight,
      network: args.network,
      ataCreatePayer: args.merchantWallet,
      ataCreateRentLamports: 2_039_280,
    },
  };
}
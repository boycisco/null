import { address } from '@solana/kit';
import {
  findAssociatedTokenPda,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { assertValidAddress } from './address.js';

/**
 * Derive the Associated Token Account (ATA) for a given mint + owner.
 *
 * Uses @solana-program/token (the web3.js v3 successor to @solana/spl-token).
 * The derivation is a PDA computation — pure math, no RPC call.
 *
 * Note: findAssociatedTokenPda is async, unlike the old sync
 * getAssociatedTokenAddressSync. Callers must await it.
 *
 * The @solana-program/* APIs use branded Address types (not plain string).
 * We validate via assertValidAddress for a clear error message, then wrap
 * with address() so the branded type is constructed at runtime.
 */
export async function deriveAta(args: {
  mint: string;
  owner: string;
  tokenProgram?: string;
}): Promise<string> {
  assertValidAddress(args.mint, 'mint');
  assertValidAddress(args.owner, 'owner');
  const tokenProgramAddress = address(args.tokenProgram ?? TOKEN_PROGRAM_ADDRESS);

  const [ata] = await findAssociatedTokenPda({
    mint: address(args.mint),
    owner: address(args.owner),
    tokenProgram: tokenProgramAddress,
  });
  return ata;
}
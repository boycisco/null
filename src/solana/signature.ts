import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import { isValidAddress } from './address.js';

/**
 * Verify a Solana wallet signature over an arbitrary message.
 *
 * Solana convention:
 *  - wallet address = base58(32-byte ed25519 public key)
 *  - signature      = base58(64-byte ed25519 signature)
 *  - message        = UTF-8 bytes the wallet was asked to sign
 *
 * We do NOT trust client-supplied public keys; the caller must supply
 * the expected address, and we recompute the key bytes from it.
 */
export function verifyWalletSignature(args: {
  address: string;
  message: string;
  signatureBase58: string;
}): boolean {
  const { address, message, signatureBase58 } = args;
  if (!isValidAddress(address)) return false;

  let publicKey: Uint8Array;
  let signature: Uint8Array;
  try {
    publicKey = bs58.decode(address);
    signature = bs58.decode(signatureBase58);
  } catch {
    return false;
  }
  if (publicKey.length !== 32 || signature.length !== 64) return false;

  const msgBytes = new TextEncoder().encode(message);
  try {
    return ed25519.verify(signature, msgBytes, publicKey);
  } catch {
    return false;
  }
}
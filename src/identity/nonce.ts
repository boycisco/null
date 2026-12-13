import { randomTokenBase58 } from '../crypto/random.js';
import { sha256Hex } from '../crypto/hash.js';

/** A wallet-challenge nonce: 32 random bytes, base58-encoded. */
export function generateNonce(): string {
  return randomTokenBase58(32);
}

/** The value stored in `wallet_challenges.nonce_hash`. */
export function hashNonce(nonce: string): string {
  return sha256Hex(nonce);
}
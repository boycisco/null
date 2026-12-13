import { randomBytes } from 'node:crypto';
import bs58 from 'bs58';

/**
 * Cryptographically secure random token, base58-encoded.
 * The default of 32 bytes = 256 bits of entropy, which is more than
 * sufficient for session tokens and wallet nonces.
 *
 * Rejects less than 16 bytes (128 bits) to prevent accidental misuse.
 */
export function randomTokenBase58(bytes = 32): string {
  if (!Number.isInteger(bytes) || bytes < 16) {
    throw new Error(`insufficient entropy: need >=16 bytes, got ${bytes}`);
  }
  return bs58.encode(randomBytes(bytes));
}
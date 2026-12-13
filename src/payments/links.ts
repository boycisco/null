import { sha256Hex } from '../crypto/hash.js';
import { randomTokenBase58 } from '../crypto/random.js';

/**
 * Generate a payment-link token. Per ADR-028 the token is opaque and
 * high-entropy (32 bytes = 256 bits). Only its SHA-256 is stored.
 *
 * The plaintext token is returned exactly once, at creation. It cannot
 * be recovered afterward.
 */
export function generatePaymentLinkToken(): {
  token: string;
  tokenHash: string;
} {
  const token = randomTokenBase58(32);
  return { token, tokenHash: sha256Hex(token) };
}

export function hashPaymentLinkToken(token: string): string {
  return sha256Hex(token);
}
import { createHash } from 'node:crypto';

/**
 * SHA-256 hex digest. Used for storing hashes of high-entropy secrets
 * (session tokens, wallet nonces). Never use this for password hashing —
 * passwords need a slow KDF (argon2/bcrypt); we have none in V1.
 */
export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}
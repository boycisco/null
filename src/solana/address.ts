import bs58 from 'bs58';

/**
 * Solana public keys are 32 bytes, base58-encoded.
 * No RPC is needed to validate — this is pure math.
 */
export function isValidAddress(input: string): boolean {
  if (typeof input !== 'string') return false;
  if (input.length < 32 || input.length > 44) return false;
  try {
    const decoded = bs58.decode(input);
    return decoded.length === 32;
  } catch {
    return false;
  }
}

export function assertValidAddress(input: string, label = 'address'): string {
  if (!isValidAddress(input)) {
    throw new Error(`invalid Solana ${label}: "${input}"`);
  }
  return input;
}
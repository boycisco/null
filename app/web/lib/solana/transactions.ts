import { PublicKey, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Signs an exact UTF-8 message string returned by the backend (e.g. /auth/challenge or /refunds/:id/message)
 * and encodes the 64-byte Ed25519 signature as base58.
 */
export async function signExactUtf8Message(
  message: string,
  signMessage: (message: Uint8Array) => Promise<Uint8Array>,
): Promise<string> {
  const messageBytes = new TextEncoder().encode(message);
  const signatureBytes = await signMessage(messageBytes);
  return bs58.encode(signatureBytes);
}

/**
 * Deserializes a wire-format v0 transaction returned by POST .../prepare,
 * requests wallet signature, and re-encodes the signed wire transaction as base64.
 */
export async function signPreparedVersionedTransaction(
  messageBase64: string,
  signTransaction: <T extends VersionedTransaction>(transaction: T) => Promise<T>,
): Promise<string> {
  const wireBytes = base64ToBytes(messageBase64);
  const unsignedTx = VersionedTransaction.deserialize(wireBytes);
  const signedTx = await signTransaction(unsignedTx);
  const signedBytes = signedTx.serialize();
  return bytesToBase64(signedBytes);
}

export function isValidSolanaAddress(address: string): boolean {
  const trimmed = address.trim();
  if (!trimmed) return false;
  try {
    const pubkey = new PublicKey(trimmed);
    return pubkey.toBase58() === trimmed;
  } catch {
    return false;
  }
}

export function isWalletRejectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  const name = err.name.toLowerCase();
  return (
    name.includes('walletsignmessageerror') ||
    name.includes('walletsigntransactionerror') ||
    msg.includes('reject') ||
    msg.includes('declined') ||
    msg.includes('cancelled') ||
    msg.includes('canceled') ||
    msg.includes('user denied')
  );
}

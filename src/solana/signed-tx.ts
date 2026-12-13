import {
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from '@solana/kit';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import { createHash } from 'node:crypto';

export interface DecodedSignedTransaction {
  signature: string;
  feePayer: string;
  messageBytes: Uint8Array;
}

/**
 * Decode a base64-encoded signed wire transaction and validate its
 * structure. Pure, synchronous, no I/O.
 *
 * Enforces:
 *   - Wire bytes decode to a valid compiled transaction
 *   - Exactly one signature slot (the fee payer)
 *   - Fee payer has a signature present (64 bytes)
 *   - `messageBytes` decodes to a valid compiled message
 *
 * Does NOT verify the signature cryptographically — that is
 * `verifySignedTransaction`.
 *
 * Throws on any structural problem.
 */
export function decodeSignedTransaction(
  signedTransactionBase64: string,
): DecodedSignedTransaction {
  if (
    typeof signedTransactionBase64 !== 'string' ||
    signedTransactionBase64.length === 0
  ) {
    throw new Error('signedTransactionBase64 must be a non-empty string');
  }

  let wireBytes: Uint8Array;
  try {
    wireBytes = new Uint8Array(Buffer.from(signedTransactionBase64, 'base64'));
  } catch {
    throw new Error('invalid base64');
  }
  if (wireBytes.length === 0) {
    throw new Error('decoded transaction is empty');
  }

  const decoder = getTransactionDecoder();
  let tx: ReturnType<typeof decoder.decode>;
  try {
    tx = decoder.decode(wireBytes);
  } catch (err) {
    throw new Error(
      `malformed transaction: ${err instanceof Error ? err.message : 'unknown'}`,
      { cause: err },
    );
  }

  const signerAddresses = Object.keys(tx.signatures);
  if (signerAddresses.length !== 1) {
    throw new Error(
      `expected exactly 1 signer, got ${signerAddresses.length}`,
    );
  }
  const feePayer = signerAddresses[0]!;

  // Kit brands the signatures map keys; runtime access is the raw address
  // string. Cast for the lookup, then validate.
  const sigBytes = (
    tx.signatures as unknown as Record<string, Uint8Array | null>
  )[feePayer];
  if (!sigBytes || sigBytes.length !== 64) {
    throw new Error('fee payer signature is missing or has invalid length');
  }

  // Validate that messageBytes decode cleanly as a compiled message.
  const msgDecoder = getCompiledTransactionMessageDecoder();
  try {
    msgDecoder.decode(tx.messageBytes);
  } catch (err) {
    throw new Error(
      `malformed message: ${err instanceof Error ? err.message : 'unknown'}`,
      { cause: err },
    );
  }

  return {
    signature: bs58.encode(sigBytes),
    feePayer,
    messageBytes: new Uint8Array(tx.messageBytes),
  };
}

/**
 * AUD-001: SHA-256 of arbitrary bytes, hex-encoded. Used to bind prepared
 * and submitted transactions by message digest.
 */
export function sha256Hex(bytes: ArrayLike<number>): string {
  // ArrayLike<number> accepts Uint8Array, Readonly<Uint8Array> (which is
  // what @solana/kit's TransactionMessageBytes brands as), and plain
  // number arrays — all reduced through Buffer.from.
  return createHash('sha256').update(Buffer.from(bytes as unknown as number[])).digest('hex');
}

/**
 * Full local verification: decode + fee payer match + Ed25519 signature
 * check over `messageBytes` + (AUD-001) SHA-256 message-hash binding.
 *
 * `expectedMessageHash`:
 *   - undefined  — hash check skipped (transitional: pre-AUD-001 callers)
 *   - null       — attempt/refund has NOT been prepared → reject
 *   - string     — hash of submitted messageBytes MUST match this value
 *
 * The hash check is the cryptographic binding between `/prepare` (which
 * computed and persisted the hash) and `/submit` (which now verifies it).
 * Without this, an attacker with a payment link can submit ANY transaction
 * they sign — including 0-lamport self-transfers — locking the invoice in
 * pending_reconciliation permanently. See docs/audit/BACKEND-AUDIT.md AUD-001.
 */
export function verifySignedTransaction(args: {
  signedTransactionBase64: string;
  expectedFeePayer: string;
  expectedMessageHash?: string | null;
}): DecodedSignedTransaction {
  const decoded = decodeSignedTransaction(args.signedTransactionBase64);

  if (decoded.feePayer !== args.expectedFeePayer) {
    throw new Error(
      `fee payer mismatch: expected ${args.expectedFeePayer}, got ${decoded.feePayer}`,
    );
  }

  const pubkeyBytes = bs58.decode(decoded.feePayer);
  const sigBytes = bs58.decode(decoded.signature);
  const valid = ed25519.verify(sigBytes, decoded.messageBytes, pubkeyBytes);
  if (!valid) {
    throw new Error('invalid Ed25519 signature over message');
  }

  // AUD-001: bind to prepared message hash
  if (args.expectedMessageHash === null) {
    throw new Error(
      'attempt has not been prepared; call /prepare before /submit',
    );
  }
  if (typeof args.expectedMessageHash === 'string') {
    const actualHash = sha256Hex(decoded.messageBytes);
    if (actualHash !== args.expectedMessageHash) {
      throw new Error(
        `submitted message does not match prepared message (hash ${actualHash.slice(0, 16)}… vs expected ${args.expectedMessageHash.slice(0, 16)}…)`,
      );
    }
  }

  return decoded;
}
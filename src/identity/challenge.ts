import { and, eq, gt, isNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { walletChallenges } from '../db/schema.js';
import { UnauthorizedError } from '../errors.js';
import { assertValidAddress } from '../solana/address.js';
import { verifyWalletSignature } from '../solana/signature.js';
import { generateNonce, hashNonce } from './nonce.js';

export const CHALLENGE_TTL_SECONDS = 5 * 60;

export interface IssuedChallenge {
  nonce: string;
  message: string;
  expiresAt: Date;
}

export interface VerifiedChallenge {
  walletAddress: string;
  network: string;
}

/**
 * Build the exact byte-sequence the wallet will sign.
 * Changing this format invalidates all in-flight challenges; only change
 * in coordination with the frontend.
 */
function buildMessage(args: {
  address: string;
  network: string;
  nonce: string;
  issuedAt: Date;
  expiresAt: Date;
}): string {
  return [
    'null authentication',
    '',
    `Address: ${args.address}`,
    `Network: ${args.network}`,
    `Nonce: ${args.nonce}`,
    `Issued At: ${args.issuedAt.toISOString()}`,
    `Expiration Time: ${args.expiresAt.toISOString()}`,
    '',
    'By signing, you authenticate with null. This signature does not authorize any blockchain transaction and cannot move funds.',
  ].join('\n');
}

export async function createChallenge(args: {
  address: string;
  network: string;
}): Promise<IssuedChallenge> {
  assertValidAddress(args.address, 'wallet address');

  const nonce = generateNonce();
  const nonceHash = hashNonce(nonce);
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + CHALLENGE_TTL_SECONDS * 1000);

  const message = buildMessage({
    address: args.address,
    network: args.network,
    nonce,
    issuedAt,
    expiresAt,
  });

  await db.insert(walletChallenges).values({
    walletAddress: args.address,
    network: args.network,
    nonceHash,
    message,
    expiresAt,
  });

  return { nonce, message, expiresAt };
}

/**
 * Atomically verify-and-consume a wallet challenge.
 *
 * Sequence:
 *  1. Look up the challenge row by nonce hash.
 *  2. Fast-fail on mismatched address/network, expiry, already-consumed.
 *  3. Verify Ed25519 signature over the STORED message bytes.
 *  4. Atomic UPDATE...WHERE consumed_at IS NULL AND expires_at > now.
 *     Two concurrent callers cannot both succeed — the loser sees 0 rows.
 *
 * We intentionally do NOT consume on signature failure: a user with a
 * mistyped signature can retry against the same challenge until it expires.
 */
export async function verifyAndConsumeChallenge(args: {
  address: string;
  network: string;
  nonce: string;
  signatureBase58: string;
}): Promise<VerifiedChallenge> {
  assertValidAddress(args.address, 'wallet address');

  const nonceHash = hashNonce(args.nonce);
  const now = new Date();

  const [challenge] = await db
    .select()
    .from(walletChallenges)
    .where(eq(walletChallenges.nonceHash, nonceHash))
    .limit(1);

  if (!challenge) {
    throw new UnauthorizedError('challenge not found', 'CHALLENGE_NOT_FOUND');
  }
  if (challenge.walletAddress !== args.address) {
    throw new UnauthorizedError('challenge address mismatch', 'CHALLENGE_MISMATCH');
  }
  if (challenge.network !== args.network) {
    throw new UnauthorizedError('challenge network mismatch', 'CHALLENGE_MISMATCH');
  }
  if (challenge.consumedAt) {
    throw new UnauthorizedError('challenge already consumed', 'CHALLENGE_CONSUMED');
  }
  if (challenge.expiresAt.getTime() <= now.getTime()) {
    throw new UnauthorizedError('challenge expired', 'CHALLENGE_EXPIRED');
  }

  const signatureValid = verifyWalletSignature({
    address: challenge.walletAddress,
    message: challenge.message,
    signatureBase58: args.signatureBase58,
  });
  if (!signatureValid) {
    throw new UnauthorizedError('invalid signature', 'INVALID_SIGNATURE');
  }

  const consumed = await db
    .update(walletChallenges)
    .set({ consumedAt: now })
    .where(
      and(
        eq(walletChallenges.id, challenge.id),
        isNull(walletChallenges.consumedAt),
        gt(walletChallenges.expiresAt, now),
      ),
    )
    .returning({ id: walletChallenges.id });

  if (consumed.length === 0) {
    // Race: another caller consumed it between our SELECT and UPDATE.
    throw new UnauthorizedError('challenge already consumed', 'CHALLENGE_CONSUMED');
  }

  return {
    walletAddress: challenge.walletAddress,
    network: challenge.network,
  };
}
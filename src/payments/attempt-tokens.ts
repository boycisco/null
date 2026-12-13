import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { paymentAttemptTokens } from '../db/schema.js';
import { sha256Hex } from '../crypto/hash.js';
import { randomTokenBase58 } from '../crypto/random.js';
import { UnauthorizedError } from '../errors.js';

export const ATTEMPT_TOKEN_TTL_SECONDS = 24 * 60 * 60;

export interface IssuedAttemptToken {
  token: string;
  expiresAt: Date;
}

export function hashAttemptToken(token: string): string {
  return sha256Hex(token);
}

/**
 * Issue an opaque access token for a payment attempt (ADR-028).
 * The plaintext is returned exactly once; only the SHA-256 is stored.
 */
export async function issueAttemptToken(args: {
  attemptId: string;
}): Promise<IssuedAttemptToken> {
  const token = randomTokenBase58(32);
  const tokenHash = sha256Hex(token);
  const expiresAt = new Date(Date.now() + ATTEMPT_TOKEN_TTL_SECONDS * 1000);
  await db.insert(paymentAttemptTokens).values({
    paymentAttemptId: args.attemptId,
    tokenHash,
    expiresAt,
  });
  return { token, expiresAt };
}

/**
 * Resolve an attempt token to the attempt id it grants access to.
 * Expired tokens are rejected with a specific error code so the client can
 * distinguish "your session ended" from "you sent garbage".
 */
export async function verifyAttemptToken(
  token: string,
): Promise<{ attemptId: string }> {
  const tokenHash = hashAttemptToken(token);
  const [row] = await db
    .select()
    .from(paymentAttemptTokens)
    .where(eq(paymentAttemptTokens.tokenHash, tokenHash))
    .limit(1);
  if (!row) {
    throw new UnauthorizedError('unknown attempt token', 'ATTEMPT_TOKEN_INVALID');
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    throw new UnauthorizedError('attempt token expired', 'ATTEMPT_TOKEN_EXPIRED');
  }
  return { attemptId: row.paymentAttemptId };
}
import { and, eq } from 'drizzle-orm';
import { sha256Hex } from '../crypto/hash.js';
import { randomTokenBase58 } from '../crypto/random.js';
import { db } from '../db/index.js';
import { sessions, userWallets, users } from '../db/schema.js';
import { UnauthorizedError } from '../errors.js';

export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface IssuedSession {
  token: string;
  expiresAt: Date;
  userId: string;
}

/**
 * Find or create the user associated with a wallet.
 * A wallet belongs to exactly one user (unique on network+address).
 *
 * Race-safe: if two callers create concurrently, one INSERT commits and
 * the other hits the unique index. The loser re-reads and returns the
 * winner's user_id.
 */
export async function findOrCreateUserForWallet(args: {
  address: string;
  network: string;
}): Promise<{ userId: string }> {
  const existing = await db
    .select({ userId: userWallets.userId })
    .from(userWallets)
    .where(
      and(
        eq(userWallets.network, args.network),
        eq(userWallets.address, args.address),
      ),
    )
    .limit(1);

  if (existing.length > 0) {
    return { userId: existing[0]!.userId };
  }

  try {
    const userId = await db.transaction(async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({})
        .returning({ id: users.id });
      if (!user) throw new Error('failed to create user');
      await tx.insert(userWallets).values({
        userId: user.id,
        network: args.network,
        address: args.address,
        verifiedAt: new Date(),
        isPrimary: true,
      });
      return user.id;
    });
    return { userId };
  } catch (err) {
    // Race: another caller created the wallet first. Re-read.
    const retry = await db
      .select({ userId: userWallets.userId })
      .from(userWallets)
      .where(
        and(
          eq(userWallets.network, args.network),
          eq(userWallets.address, args.address),
        ),
      )
      .limit(1);
    if (retry.length > 0) return { userId: retry[0]!.userId };
    throw err;
  }
}

/** Issue a session token. Only the SHA-256 of the token is stored. */
export async function createSession(args: { userId: string }): Promise<IssuedSession> {
  const token = randomTokenBase58(32);
  const tokenHash = sha256Hex(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
  await db.insert(sessions).values({
    userId: args.userId,
    tokenHash,
    expiresAt,
  });
  return { token, expiresAt, userId: args.userId };
}

export async function verifySessionToken(
  token: string,
): Promise<{ userId: string; sessionId: string }> {
  const tokenHash = sha256Hex(token);
  // AUD-016: join users so we can reject sessions belonging to suspended
  // or disabled accounts. Pre-fix, users.status was ignored at every gate,
  // making account suspension functionally a no-op.
  const [row] = await db
    .select({
      id: sessions.id,
      userId: sessions.userId,
      expiresAt: sessions.expiresAt,
      revokedAt: sessions.revokedAt,
      userStatus: users.status,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(eq(sessions.tokenHash, tokenHash))
    .limit(1);

  if (!row) throw new UnauthorizedError('session not found', 'SESSION_NOT_FOUND');
  if (row.revokedAt) throw new UnauthorizedError('session revoked', 'SESSION_REVOKED');
  if (row.expiresAt.getTime() <= Date.now()) {
    throw new UnauthorizedError('session expired', 'SESSION_EXPIRED');
  }
  if (row.userStatus !== 'active') {
    throw new UnauthorizedError('account is not active', 'ACCOUNT_INACTIVE');
  }
  return { userId: row.userId, sessionId: row.id };
}

export async function revokeSession(sessionId: string): Promise<void> {
  await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, sessionId));
}

/**
 * Complete auth flow: verify + consume challenge, upsert user, issue session.
 * This is the single entry point the HTTP layer will call in Phase 3d.
 */
export async function verifyChallengeAndIssueSession(args: {
  address: string;
  network: string;
  nonce: string;
  signatureBase58: string;
}): Promise<{ userId: string; sessionToken: string; sessionExpiresAt: Date }> {
  const { verifyAndConsumeChallenge } = await import('./challenge.js');
  const verified = await verifyAndConsumeChallenge(args);
  const { userId } = await findOrCreateUserForWallet({
    address: verified.walletAddress,
    network: verified.network,
  });

  // AUD-016: refuse to issue a new session for a suspended/disabled user.
  const [user] = await db
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user || user.status !== 'active') {
    throw new UnauthorizedError('account is not active', 'ACCOUNT_INACTIVE');
  }

  const session = await createSession({ userId });
  return {
    userId,
    sessionToken: session.token,
    sessionExpiresAt: session.expiresAt,
  };
}
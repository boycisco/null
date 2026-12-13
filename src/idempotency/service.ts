import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { idempotencyKeys } from '../db/schema.js';

export const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;
export const IN_FLIGHT_POLL_MS = 200;
export const IN_FLIGHT_MAX_WAIT_MS = 5_000;
export const STALE_CLAIM_AGE_MS = 60_000;

export type IdempotencyOutcome =
  | { kind: 'claimed'; rowId: string }
  | { kind: 'replay'; statusCode: number; body: unknown }
  | { kind: 'mismatch' }
  | { kind: 'in_flight' };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ClaimArgs {
  scope: string;
  keyHash: string;
  requestHash: string;
}

export async function claim(args: ClaimArgs): Promise<IdempotencyOutcome> {
  const { scope, keyHash, requestHash } = args;
  const expiresAt = new Date(Date.now() + IDEMPOTENCY_TTL_SECONDS * 1000);

  const [inserted] = await db
    .insert(idempotencyKeys)
    .values({ scope, keyHash, requestHash, expiresAt })
    .onConflictDoNothing({
      target: [idempotencyKeys.scope, idempotencyKeys.keyHash],
    })
    .returning({ id: idempotencyKeys.id });

  if (inserted) {
    return { kind: 'claimed', rowId: inserted.id };
  }

  const [existing] = await db
    .select()
    .from(idempotencyKeys)
    .where(
      and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.keyHash, keyHash)),
    )
    .limit(1);

  if (!existing) {
    return claim(args);
  }

  const now = Date.now();

  // Hard expiry → reclaimable
  if (existing.expiresAt.getTime() <= now) {
    await db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, existing.id));
    return claim(args);
  }

  // Different request body → mismatch
  if (existing.requestHash !== requestHash) {
    return { kind: 'mismatch' };
  }

  // Completed → replay
  if (existing.responseStatus !== null) {
    return {
      kind: 'replay',
      statusCode: existing.responseStatus,
      body: existing.responseBody,
    };
  }

  // Stale in-flight → reclaim immediately (do NOT poll, the original
  // process is assumed dead)
  if (now - existing.createdAt.getTime() > STALE_CLAIM_AGE_MS) {
    await db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, existing.id));
    return claim(args);
  }

  // Recent in-flight → poll for completion
  const deadline = now + IN_FLIGHT_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(IN_FLIGHT_POLL_MS);
    const [row] = await db
      .select()
      .from(idempotencyKeys)
      .where(eq(idempotencyKeys.id, existing.id))
      .limit(1);
    if (!row) {
      return claim(args);
    }
    if (row.responseStatus !== null) {
      return {
        kind: 'replay',
        statusCode: row.responseStatus,
        body: row.responseBody,
      };
    }
  }

  return { kind: 'in_flight' };
}

export async function releaseClaim(rowId: string): Promise<void> {
  await db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, rowId));
}
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { pricingSnapshots } from '../db/schema.js';
import { NotFoundError } from '../errors.js';
import { formatUnits, parseUnits } from '../money.js';
import { RATE_DECIMALS } from './calculate.js';
import type { RateResult } from './types.js';

export const FRESHNESS_THRESHOLD_SECONDS = 300;

export type FreshnessStatus = 'fresh' | 'stale' | 'unknown';

export function classifyFreshness(
  result: RateResult,
  now: Date = new Date(),
  thresholdSeconds: number = FRESHNESS_THRESHOLD_SECONDS,
): FreshnessStatus {
  if (!result.providerTimestamp) return 'unknown';
  const ageSeconds =
    (now.getTime() - result.providerTimestamp.getTime()) / 1000;
  return ageSeconds <= thresholdSeconds ? 'fresh' : 'stale';
}

export type DBConn =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Postgres NUMERIC(30,12) pads values to scale — "1.0003" comes back as
 * "1.000300000000". Strip trailing zeros so callers see the canonical form
 * regardless of DB formatting.
 */
function normalizeRate(dbValue: string): string {
  try {
    return formatUnits(parseUnits(dbValue, RATE_DECIMALS), RATE_DECIMALS);
  } catch {
    return dbValue;
  }
}

export interface SnapshotRecord {
  id: string;
  baseAsset: string;
  quoteCurrency: string;
  rate: string;
  provider: string;
  freshnessStatus: FreshnessStatus;
  retrievedAt: Date;
}

export async function persistPricingSnapshot(args: {
  baseAsset: string;
  quoteCurrency: string;
  result: RateResult;
  freshness?: FreshnessStatus;
  /** AUD-024: if provided, persist inside this transaction so a downstream
   *  failure rolls back the snapshot (preventing orphans). */
  tx?: DBConn;
}): Promise<SnapshotRecord> {
  const conn = args.tx ?? db;
  const freshness = args.freshness ?? classifyFreshness(args.result);

  const [row] = await conn
    .insert(pricingSnapshots)
    .values({
      baseAsset: args.baseAsset,
      quoteCurrency: args.quoteCurrency,
      rate: args.result.rate,
      provider: args.result.provider,
      providerTimestamp: args.result.providerTimestamp,
      retrievedAt: args.result.retrievedAt,
      isFallback: false,
      freshnessStatus: freshness,
      metadata: args.result.metadata,
    })
    .returning();

  if (!row) throw new Error('failed to persist pricing snapshot');

  return {
    id: row.id,
    baseAsset: row.baseAsset,
    quoteCurrency: row.quoteCurrency,
    rate: normalizeRate(row.rate),
    provider: row.provider,
    freshnessStatus: row.freshnessStatus as FreshnessStatus,
    retrievedAt: row.retrievedAt,
  };
}

export async function getPricingSnapshot(id: string): Promise<SnapshotRecord> {
  const [row] = await db
    .select()
    .from(pricingSnapshots)
    .where(eq(pricingSnapshots.id, id))
    .limit(1);
  if (!row) throw new NotFoundError('pricing snapshot not found');
  return {
    id: row.id,
    baseAsset: row.baseAsset,
    quoteCurrency: row.quoteCurrency,
    rate: normalizeRate(row.rate),
    provider: row.provider,
    freshnessStatus: row.freshnessStatus as FreshnessStatus,
    retrievedAt: row.retrievedAt,
  };
}
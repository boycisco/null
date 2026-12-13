import { StalePriceError, ValidationError } from '../errors.js';
import type { CurrencyRecord } from '../reference/service.js';
import { calculateUsdcTarget } from './calculate.js';
import {
  classifyFreshness,
  persistPricingSnapshot,
  type DBConn,
  type SnapshotRecord,
} from './snapshot.js';
import type { PriceProvider } from './types.js';

/**
 * CoinGecko slug for USDC on both mainnet and devnet.
 * Mapped here so Phase 5 (invoices) does not need to know the provider.
 */
export const USDC_COINGECKO_ID = 'usd-coin';

/** USDC has 6 decimals on every network we support. */
export const USDC_DECIMALS = 6;

export interface UsdcTarget {
  /** The USDC settlement target, in raw token units. */
  targetRaw: bigint;
  /** The persisted pricing snapshot the target was derived from. */
  snapshot: SnapshotRecord;
  /** True if the rate's age exceeded FRESHNESS_THRESHOLD_SECONDS. */
  freshnessStatus: 'fresh' | 'stale' | 'unknown';
}

/**
 * Compute the USDC settlement target for a fiat invoice and persist the
 * snapshot used to derive it.
 *
 * Called by Phase 5 (invoice creation) inside its transaction boundary.
 * The pricing provider call and snapshot persistence happen BEFORE the
 * invoice insert - the invoice row's settlement_target_raw is then
 * immutable (ADR-010).
 *
 * AUD-024: caller may pass `tx` to make the snapshot insert run inside
 * their transaction, so a downstream failure rolls back the snapshot.
 *
 * Rejects `stale` and `unknown` snapshots (ADR-044). Refreshing or
 * substituting a rate silently is prohibited.
 */
export async function getUsdcTargetForInvoice(args: {
  amountMinor: bigint;
  currency: CurrencyRecord;
  provider: PriceProvider;
  /** AUD-024: if provided, the pricing snapshot insert runs inside this
   *  transaction so a failed caller rolls it back atomically. */
  tx?: DBConn;
}): Promise<UsdcTarget> {
  const { amountMinor, currency, provider } = args;

  const rateResult = await provider.getRate({
    baseAssetId: USDC_COINGECKO_ID,
    quoteCurrency: currency.code,
  });

  if (!rateResult) {
    throw new ValidationError(
      `no rate available for ${currency.code}: provider returned no data`,
      'PRICE_UNAVAILABLE',
    );
  }

  const freshness = classifyFreshness(rateResult);
  if (freshness !== 'fresh') {
    throw new StalePriceError(
      `refusing to build an invoice on ${freshness} price for ${currency.code}`,
      'PRICE_' + freshness.toUpperCase(),
    );
  }

  const targetRaw = calculateUsdcTarget({
    amountMinor,
    currencyDecimals: currency.decimals,
    usdcDecimals: USDC_DECIMALS,
    rate: rateResult.rate,
  });

  const snapshot = await persistPricingSnapshot({
    baseAsset: 'USDC',
    quoteCurrency: currency.code,
    result: rateResult,
    freshness,
    ...(args.tx ? { tx: args.tx } : {}),
  });

  return { targetRaw, snapshot, freshnessStatus: freshness };
}
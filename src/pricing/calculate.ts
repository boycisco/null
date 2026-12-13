import {
  U64_MAX,
  assertU64,
  mulDivFloor,
  parseUnits,
} from '../money.js';

const I64_MAX = (1n << 63n) - 1n;

/**
 * Exact USDC settlement target for a fiat invoice.
 *
 *   settlement_usdc_raw = amount_minor × 10^(usdc_decimals + rate_decimals)
 *                       / (10^currency_decimals × rate_scaled)
 *
 * where rate_scaled = parseUnits(rate, rate_decimals) and rate is the
 * price of 1 USDC in the invoice currency (e.g., 1600.50 NGN per USDC).
 *
 * All arithmetic is bigint. Floor rounding: the merchant never receives
 * more USDC than the rate implies. Surplus from swap execution is separate.
 */
export const RATE_DECIMALS = 12;

export function calculateUsdcTarget(args: {
  amountMinor: bigint;
  currencyDecimals: number;
  usdcDecimals: number;
  rate: string;
}): bigint {
  const { amountMinor, currencyDecimals, usdcDecimals, rate } = args;

  if (amountMinor <= 0n) {
    throw new Error(`amount_minor must be positive, got ${amountMinor}`);
  }
  if (amountMinor > I64_MAX) {
    throw new Error(`amount_minor exceeds signed i64: ${amountMinor}`);
  }
  if (!Number.isInteger(currencyDecimals) || currencyDecimals < 0) {
    throw new Error(`invalid currency decimals: ${currencyDecimals}`);
  }
  if (!Number.isInteger(usdcDecimals) || usdcDecimals < 0) {
    throw new Error(`invalid usdc decimals: ${usdcDecimals}`);
  }

  const rateScaled = parseUnits(rate, RATE_DECIMALS);
  if (rateScaled <= 0n) {
    throw new Error(`rate must be positive, got ${rate}`);
  }

  const numerator =
    amountMinor * 10n ** BigInt(usdcDecimals + RATE_DECIMALS);
  const denominator = 10n ** BigInt(currencyDecimals) * rateScaled;
  const result = mulDivFloor(numerator, 1n, denominator);

  if (result <= 0n) {
    throw new Error(
      `settlement target rounds to zero: amount=${amountMinor} rate=${rate}`,
    );
  }
  assertU64(result, 'settlement_target_raw');
  return result;
}

export { U64_MAX };
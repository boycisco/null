/**
 * Pure BigInt decimal formatting and parsing utilities.
 * Never uses floating-point arithmetic (`parseFloat`, `Number`) for monetary amounts.
 */

export function formatRawAmount(
  raw: string,
  decimals: number,
  options?: {
    minFractionDigits?: number;
    maxFractionDigits?: number;
    useGrouping?: boolean;
  },
): string {
  if (!/^-?\d+$/.test(raw.trim())) {
    return '0';
  }
  const trimmed = raw.trim();
  const isNegative = trimmed.startsWith('-');
  const digitsOnly = isNegative ? trimmed.slice(1) : trimmed;
  const val = BigInt(digitsOnly);

  if (decimals <= 0) {
    const intFormatted = options?.useGrouping === false ? val.toString() : groupThousands(val.toString());
    return isNegative ? `-${intFormatted}` : intFormatted;
  }

  const base = BigInt(10) ** BigInt(decimals);
  const whole = val / base;
  const remainder = val % base;

  const paddedFrac = remainder.toString().padStart(decimals, '0');
  const maxFrac = options?.maxFractionDigits ?? decimals;
  const minFrac = options?.minFractionDigits ?? Math.min(2, decimals);

  let frac = paddedFrac.slice(0, maxFrac);
  // Trim trailing zeros down to minFrac
  while (frac.length > minFrac && frac.endsWith('0')) {
    frac = frac.slice(0, -1);
  }
  while (frac.length < minFrac) {
    frac = `${frac}0`;
  }

  const wholeStr = options?.useGrouping === false ? whole.toString() : groupThousands(whole.toString());
  const sign = isNegative && val > BigInt(0) ? '-' : '';
  return frac.length > 0 ? `${sign}${wholeStr}.${frac}` : `${sign}${wholeStr}`;
}

export function formatUsdcRaw(raw: string, options?: { minFractionDigits?: number; maxFractionDigits?: number }): string {
  return formatRawAmount(raw, 6, {
    minFractionDigits: options?.minFractionDigits ?? 2,
    maxFractionDigits: options?.maxFractionDigits ?? 6,
  });
}

export function formatFiatMinor(
  minor: string,
  symbol: string,
  decimals: number,
): string {
  const formatted = formatRawAmount(minor, decimals, {
    minFractionDigits: decimals,
    maxFractionDigits: decimals,
    useGrouping: true,
  });
  return `${symbol}${formatted}`;
}

/**
 * Parses a human-entered decimal string (e.g. "100.50" or "100,50") into an exact integer string
 * scaled by `decimals` using BigInt string math only.
 */
export function parseHumanAmountToRaw(
  input: string,
  decimals: number,
): { ok: true; raw: string; normalized: string } | { ok: false; error: string } {
  const cleaned = input.trim().replace(/\s+/g, '');
  if (!cleaned) {
    return { ok: false, error: 'Enter an amount.' };
  }

  // Handle comma decimal separator safely:
  // - If only comma exists and appears once with <= decimals digits after it (e.g. "100,50"), treat as decimal separator.
  // - Reject ambiguous multi-separator inputs cleanly.
  let normalized = cleaned;
  const commaCount = (cleaned.match(/,/g) || []).length;
  const dotCount = (cleaned.match(/\./g) || []).length;

  if (commaCount > 0 && dotCount > 0) {
    return { ok: false, error: 'Use a single decimal point (.) without mixing separators.' };
  }
  if (commaCount === 1 && dotCount === 0) {
    const [, afterComma] = cleaned.split(',');
    if (decimals === 0) {
      return { ok: false, error: 'This currency does not support decimal places.' };
    }
    if (afterComma.length <= decimals) {
      normalized = cleaned.replace(',', '.');
    } else {
      return { ok: false, error: `Maximum ${decimals} decimal places allowed.` };
    }
  } else if (commaCount > 1) {
    return { ok: false, error: 'Enter a valid numeric amount without grouping commas.' };
  }

  if (normalized.startsWith('-')) {
    return { ok: false, error: 'Amount must be greater than zero.' };
  }

  if (decimals === 0) {
    if (!/^\d+$/.test(normalized)) {
      return { ok: false, error: 'Enter a whole number without decimals.' };
    }
    const rawVal = BigInt(normalized);
    if (rawVal <= BigInt(0)) {
      return { ok: false, error: 'Amount must be greater than zero.' };
    }
    return { ok: true, raw: rawVal.toString(), normalized: rawVal.toString() };
  }

  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    return { ok: false, error: 'Enter a valid numeric amount.' };
  }

  const [wholePart, fracPart = ''] = normalized.split('.');
  if (fracPart.length > decimals) {
    return { ok: false, error: `Maximum ${decimals} decimal places allowed.` };
  }

  const paddedFrac = fracPart.padEnd(decimals, '0');
  const combined = `${wholePart}${paddedFrac}`;
  const rawVal = BigInt(combined);

  if (rawVal <= BigInt(0)) {
    return { ok: false, error: 'Amount must be greater than zero.' };
  }

  return { ok: true, raw: rawVal.toString(), normalized };
}

function groupThousands(intStr: string): string {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function truncateAddress(address: string, head = 4, tail = 4): string {
  if (!address) return '';
  if (address.length <= head + tail + 1) return address;
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

export function formatRelativeTime(isoString: string, nowMs: number = Date.now()): string {
  const target = Date.parse(isoString);
  if (Number.isNaN(target)) return isoString;
  const diffSec = Math.round((target - nowMs) / 1000);
  const absSec = Math.abs(diffSec);

  if (absSec < 45) {
    return diffSec >= 0 ? 'in moments' : 'just now';
  }
  const rtf = typeof Intl !== 'undefined' && Intl.RelativeTimeFormat
    ? new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
    : null;

  if (absSec < 3600) {
    const mins = Math.round(diffSec / 60);
    return rtf ? rtf.format(mins, 'minute') : `${Math.abs(mins)}m`;
  }
  if (absSec < 86400) {
    const hrs = Math.round(diffSec / 3600);
    return rtf ? rtf.format(hrs, 'hour') : `${Math.abs(hrs)}h`;
  }
  const days = Math.round(diffSec / 86400);
  if (Math.abs(days) < 30) {
    return rtf ? rtf.format(days, 'day') : `${Math.abs(days)}d`;
  }
  return new Date(target).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function formatAbsoluteTime(isoString: string): string {
  const target = Date.parse(isoString);
  if (Number.isNaN(target)) return isoString;
  return new Date(target).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

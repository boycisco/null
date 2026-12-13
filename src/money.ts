const U64_MAX: bigint = (1n << 64n) - 1n;
const U64_MIN: bigint = 0n;

export { U64_MAX, U64_MIN };

export function add(a: bigint, b: bigint): bigint {
  return a + b;
}

export function sub(a: bigint, b: bigint): bigint {
  if (b > a) {
    throw new Error(`subtraction would go negative: ${a} - ${b}`);
  }
  return a - b;
}

export function assertNonNegative(v: bigint, label = 'amount'): void {
  if (v < 0n) {
    throw new Error(`${label} must be non-negative, got ${v}`);
  }
}

export function assertU64(v: bigint, label = 'amount'): void {
  if (v < U64_MIN || v > U64_MAX) {
    throw new Error(`${label} outside u64 range: ${v}`);
  }
}

export function mulDivFloor(a: bigint, b: bigint, c: bigint): bigint {
  if (c === 0n) throw new Error('mulDiv: division by zero');
  return (a * b) / c;
}

export function mulDivCeil(a: bigint, b: bigint, c: bigint): bigint {
  if (c === 0n) throw new Error('mulDiv: division by zero');
  const n = a * b;
  return n === 0n ? 0n : (n + c - 1n) / c;
}

const DECIMAL_RE = /^(-?)(\d+)(?:\.(\d+))?$/;

export function parseUnits(input: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0) {
    throw new Error(`decimals must be a non-negative integer, got ${decimals}`);
  }
  const m = DECIMAL_RE.exec(input.trim());
  if (!m) {
    throw new Error(`invalid decimal string: "${input}"`);
  }
  const sign = m[1] ?? '';
  const intPart = m[2];
  const fracPart = m[3] ?? '';
  if (intPart === undefined) {
    throw new Error(`invalid decimal string: "${input}"`);
  }
  if (fracPart.length > decimals) {
    throw new Error(
      `too many fractional digits for decimals=${decimals}: "${input}"`,
    );
  }
  const scale = 10n ** BigInt(decimals);
  const intValue = BigInt(intPart) * scale;
  const fracValue = BigInt(fracPart.padEnd(decimals, '0') || '0');
  const total = intValue + fracValue;
  return sign === '-' ? -total : total;
}

export function formatUnits(value: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0) {
    throw new Error(`decimals must be a non-negative integer, got ${decimals}`);
  }
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const intPart = abs / scale;
  const fracPart = abs % scale;

  if (fracPart === 0n) {
    return (negative ? '-' : '') + intPart.toString();
  }
  const fracStr = fracPart
    .toString()
    .padStart(decimals, '0')
    .replace(/0+$/, '');
  return (negative ? '-' : '') + `${intPart}.${fracStr}`;
}
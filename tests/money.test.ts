import { describe, expect, it } from 'vitest';
import {
  U64_MAX,
  add,
  assertNonNegative,
  assertU64,
  formatUnits,
  mulDivCeil,
  mulDivFloor,
  parseUnits,
  sub,
} from '../src/money.js';

describe('money.add', () => {
  it('adds small numbers', () => {
    expect(add(1n, 2n)).toBe(3n);
  });
  it('handles the top of u64', () => {
    expect(add(U64_MAX - 1n, 1n)).toBe(U64_MAX);
  });
});

describe('money.sub', () => {
  it('subtracts', () => {
    expect(sub(5n, 3n)).toBe(2n);
  });
  it('throws if it would go negative', () => {
    expect(() => sub(3n, 5n)).toThrow(/negative/);
  });
});

describe('money.assertNonNegative', () => {
  it('allows 0 and positives', () => {
    assertNonNegative(0n);
    assertNonNegative(100n);
  });
  it('rejects negatives', () => {
    expect(() => assertNonNegative(-1n)).toThrow();
  });
});

describe('money.assertU64', () => {
  it('allows the full range', () => {
    assertU64(0n);
    assertU64(U64_MAX);
  });
  it('rejects overflow', () => {
    expect(() => assertU64(U64_MAX + 1n)).toThrow(/u64/);
  });
  it('rejects negative', () => {
    expect(() => assertU64(-1n)).toThrow(/u64/);
  });
});

describe('money.mulDiv', () => {
  it('floors', () => {
    expect(mulDivFloor(10n, 3n, 4n)).toBe(7n);
  });
  it('ceils', () => {
    expect(mulDivCeil(10n, 3n, 4n)).toBe(8n);
  });
  it('is exact when divisible', () => {
    expect(mulDivFloor(10n, 2n, 4n)).toBe(5n);
    expect(mulDivCeil(10n, 2n, 4n)).toBe(5n);
  });
  it('rejects division by zero', () => {
    expect(() => mulDivFloor(1n, 1n, 0n)).toThrow();
    expect(() => mulDivCeil(1n, 1n, 0n)).toThrow();
  });
});

describe('money.parseUnits', () => {
  it('parses whole numbers', () => {
    expect(parseUnits('100', 6)).toBe(100_000_000n);
  });
  it('parses fractional numbers', () => {
    expect(parseUnits('1.5', 6)).toBe(1_500_000n);
    expect(parseUnits('0.000001', 6)).toBe(1n);
  });
  it('parses negatives', () => {
    expect(parseUnits('-2.25', 6)).toBe(-2_250_000n);
  });
  it('rejects too many decimals', () => {
    expect(() => parseUnits('1.1234567', 6)).toThrow(/fractional/);
  });
  it('rejects garbage', () => {
    expect(() => parseUnits('1.2.3', 6)).toThrow();
    expect(() => parseUnits('abc', 6)).toThrow();
    expect(() => parseUnits('', 6)).toThrow();
  });
  it('rejects scientific notation', () => {
    expect(() => parseUnits('1e6', 6)).toThrow();
  });
});

describe('money.formatUnits', () => {
  it('formats whole', () => {
    expect(formatUnits(100_000_000n, 6)).toBe('100');
  });
  it('formats fractional', () => {
    expect(formatUnits(1_500_000n, 6)).toBe('1.5');
  });
  it('formats negative', () => {
    expect(formatUnits(-2_250_000n, 6)).toBe('-2.25');
  });
  it('strips trailing zeros', () => {
    expect(formatUnits(1_000_000n, 6)).toBe('1');
  });
  it('round-trips parse -> format -> parse', () => {
    const cases = ['0', '1', '1.5', '100', '0.000001', '999999999'];
    for (const c of cases) {
      expect(formatUnits(parseUnits(c, 6), 6)).toBe(c);
    }
  });
});
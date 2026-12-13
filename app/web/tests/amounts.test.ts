import { describe, expect, it } from 'vitest';
import {
  formatFiatMinor,
  formatRawAmount,
  formatUsdcRaw,
  parseHumanAmountToRaw,
  truncateAddress,
} from '@/lib/utils/amounts';

describe('BigInt amount formatting', () => {
  it('formats 6-decimal USDC raw strings accurately without float rounding', () => {
    expect(formatUsdcRaw('100000000')).toBe('100.00');
    expect(formatUsdcRaw('10500000')).toBe('10.50');
    expect(formatUsdcRaw('123456')).toBe('0.123456');
    // > Number.MAX_SAFE_INTEGER (2^53 - 1 = 9007199254740991)
    expect(formatUsdcRaw('9007199254740999000001')).toBe('9,007,199,254,740,999.000001');
  });

  it('formats fiat minor amounts for 2-decimal and 0-decimal currencies', () => {
    expect(formatFiatMinor('10000', '$', 2)).toBe('$100.00');
    expect(formatFiatMinor('250050', '₦', 2)).toBe('₦2,500.50');
    expect(formatFiatMinor('15000', '¥', 0)).toBe('¥15,000');
  });

  it('formats arbitrary token decimals cleanly', () => {
    expect(formatRawAmount('500000000', 9, { minFractionDigits: 2, maxFractionDigits: 9 })).toBe('0.50');
    expect(formatRawAmount('1234567890', 9, { minFractionDigits: 2, maxFractionDigits: 9 })).toBe('1.23456789');
  });
});

describe('parseHumanAmountToRaw', () => {
  it('parses decimal amounts into exact minor/raw integer strings', () => {
    expect(parseHumanAmountToRaw('100', 2)).toEqual({
      ok: true,
      raw: '10000',
      normalized: '100',
    });
    expect(parseHumanAmountToRaw('100.50', 2)).toEqual({
      ok: true,
      raw: '10050',
      normalized: '100.50',
    });
    expect(parseHumanAmountToRaw('10.123456', 6)).toEqual({
      ok: true,
      raw: '10123456',
      normalized: '10.123456',
    });
  });

  it('normalizes European comma decimal separators cleanly', () => {
    expect(parseHumanAmountToRaw('100,50', 2)).toEqual({
      ok: true,
      raw: '10050',
      normalized: '100.50',
    });
  });

  it('enforces 0-decimal currencies like JPY', () => {
    expect(parseHumanAmountToRaw('5000', 0)).toEqual({
      ok: true,
      raw: '5000',
      normalized: '5000',
    });
    const invalidDecimal = parseHumanAmountToRaw('5000.5', 0);
    expect(invalidDecimal.ok).toBe(false);
    const invalidComma = parseHumanAmountToRaw('5000,5', 0);
    expect(invalidComma.ok).toBe(false);
  });

  it('rejects non-numeric, zero, negative, and over-precision amounts', () => {
    expect(parseHumanAmountToRaw('abc', 2).ok).toBe(false);
    expect(parseHumanAmountToRaw('0', 2).ok).toBe(false);
    expect(parseHumanAmountToRaw('-10', 2).ok).toBe(false);
    expect(parseHumanAmountToRaw('10.123', 2).ok).toBe(false);
  });
});

describe('truncateAddress', () => {
  it('truncates Solana pubkeys and signatures as 4+4 by default', () => {
    expect(truncateAddress('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')).toBe('EPjF…Dt1v');
    expect(truncateAddress('short')).toBe('short');
  });
});

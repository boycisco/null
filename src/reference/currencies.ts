/**
 * Canonical fiat currency registry (ADR-009).
 * Adding a currency here does NOT mean CoinGecko/FX coverage exists —
 * coverage is a separate provider gate (TV-006, TV-007).
 */
export interface FiatCurrencySeed {
  code: string;
  name: string;
  symbol: string;
  /** ISO 4217 minor-unit precision. */
  decimals: number;
}

export const FIAT_CURRENCIES: FiatCurrencySeed[] = [
  { code: 'USD', name: 'US Dollar', symbol: '$', decimals: 2 },
  { code: 'EUR', name: 'Euro', symbol: '€', decimals: 2 },
  { code: 'GBP', name: 'British Pound', symbol: '£', decimals: 2 },
  { code: 'NGN', name: 'Nigerian Naira', symbol: '₦', decimals: 2 },
  { code: 'KES', name: 'Kenyan Shilling', symbol: 'KSh', decimals: 2 },
  { code: 'GHS', name: 'Ghanaian Cedi', symbol: '₵', decimals: 2 },
  { code: 'ZAR', name: 'South African Rand', symbol: 'R', decimals: 2 },
  { code: 'INR', name: 'Indian Rupee', symbol: '₹', decimals: 2 },
  { code: 'BRL', name: 'Brazilian Real', symbol: 'R$', decimals: 2 },
  { code: 'JPY', name: 'Japanese Yen', symbol: '¥', decimals: 0 },
];
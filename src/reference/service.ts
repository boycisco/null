import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { fiatCurrencies, paymentTokens } from '../db/schema.js';
import { NotFoundError, ValidationError } from '../errors.js';
import { FIAT_CURRENCIES } from './currencies.js';
import { PAYMENT_TOKENS } from './tokens.js';

export interface CurrencyRecord {
  code: string;
  name: string;
  symbol: string;
  decimals: number;
  isEnabled: boolean;
}

export interface TokenRecord {
  id: string;
  network: string;
  mintAddress: string;
  tokenProgram: string;
  symbol: string;
  name: string;
  decimals: number;
  isStablecoin: boolean;
  riskStatus: string;
  isEnabled: boolean;
}

function toCurrency(row: typeof fiatCurrencies.$inferSelect): CurrencyRecord {
  return {
    code: row.code,
    name: row.name,
    symbol: row.symbol,
    decimals: row.decimals,
    isEnabled: row.isEnabled,
  };
}

function toToken(row: typeof paymentTokens.$inferSelect): TokenRecord {
  return {
    id: row.id,
    network: row.network,
    mintAddress: row.mintAddress,
    tokenProgram: row.tokenProgram,
    symbol: row.symbol,
    name: row.name,
    decimals: row.decimals,
    isStablecoin: row.isStablecoin,
    riskStatus: row.riskStatus,
    isEnabled: row.isEnabled,
  };
}

export interface SeedResult {
  currencies: number;
  tokens: number;
}

/**
 * Idempotent reference-data seed.
 *
 * Safe to run repeatedly. On conflict we only refresh `name` and `symbol`
 * — never `decimals`, `mint_address`, `token_program`, or `is_enabled`.
 * Those require an explicit migration or admin action (ADR-043).
 */
export async function seedReference(): Promise<SeedResult> {
  for (const c of FIAT_CURRENCIES) {
    await db
      .insert(fiatCurrencies)
      .values({ ...c, isEnabled: true })
      .onConflictDoUpdate({
        target: fiatCurrencies.code,
        set: {
          name: c.name,
          symbol: c.symbol,
          updatedAt: new Date(),
        },
      });
  }

  for (const t of PAYMENT_TOKENS) {
    await db
      .insert(paymentTokens)
      .values(t)
      .onConflictDoUpdate({
        target: [
          paymentTokens.network,
          paymentTokens.mintAddress,
          paymentTokens.tokenProgram,
        ],
        set: {
          name: t.name,
          symbol: t.symbol,
          updatedAt: new Date(),
        },
      });
  }

  return { currencies: FIAT_CURRENCIES.length, tokens: PAYMENT_TOKENS.length };
}

export async function listEnabledCurrencies(): Promise<CurrencyRecord[]> {
  const rows = await db
    .select()
    .from(fiatCurrencies)
    .where(eq(fiatCurrencies.isEnabled, true));
  return rows.map(toCurrency);
}

export async function getCurrency(code: string): Promise<CurrencyRecord> {
  const [row] = await db
    .select()
    .from(fiatCurrencies)
    .where(eq(fiatCurrencies.code, code))
    .limit(1);
  if (!row) throw new NotFoundError(`unknown currency: ${code}`);
  return toCurrency(row);
}

export async function requireEnabledCurrency(code: string): Promise<CurrencyRecord> {
  const row = await getCurrency(code);
  if (!row.isEnabled) {
    throw new ValidationError(`currency is disabled: ${code}`);
  }
  return row;
}

export async function listEnabledTokens(args: {
  network?: string;
} = {}): Promise<TokenRecord[]> {
  const conditions = [eq(paymentTokens.isEnabled, true)];
  if (args.network) conditions.push(eq(paymentTokens.network, args.network));
  const rows = await db
    .select()
    .from(paymentTokens)
    .where(and(...conditions));
  return rows.map(toToken);
}

export async function getTokenByMint(args: {
  network: string;
  mintAddress: string;
}): Promise<TokenRecord | null> {
  const [row] = await db
    .select()
    .from(paymentTokens)
    .where(
      and(
        eq(paymentTokens.network, args.network),
        eq(paymentTokens.mintAddress, args.mintAddress),
      ),
    )
    .limit(1);
  return row ? toToken(row) : null;
}

export async function requireEnabledTokenByMint(args: {
  network: string;
  mintAddress: string;
}): Promise<TokenRecord> {
  const token = await getTokenByMint(args);
  if (!token) {
    throw new ValidationError(
      `unsupported token on ${args.network}: ${args.mintAddress}`,
    );
  }
  if (!token.isEnabled) {
    throw new ValidationError(
      `token is disabled: ${token.symbol} on ${args.network}`,
    );
  }
  return token;
}
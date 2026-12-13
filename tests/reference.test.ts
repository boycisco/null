import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { config } from '../src/config.js';
import {
  getCurrency,
  getTokenByMint,
  listEnabledCurrencies,
  listEnabledTokens,
  requireEnabledCurrency,
  requireEnabledTokenByMint,
  seedReference,
} from '../src/reference/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

beforeAll(async () => {
  await seedReference();
});

afterAll(async () => {
  await testSql.end();
});

describe('reference - seed idempotency', () => {
  it('seeds exactly 10 currencies and 4 tokens', async () => {
    const [c] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM fiat_currencies`;
    const [t] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM payment_tokens`;
    expect(c?.count).toBe('10');
    expect(t?.count).toBe('4');
  });

  it('running seed twice does not duplicate rows', async () => {
    await seedReference();
    await seedReference();
    const [c] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM fiat_currencies`;
    const [t] = await testSql<[{ count: string }]>`SELECT COUNT(*)::text AS count FROM payment_tokens`;
    expect(c?.count).toBe('10');
    expect(t?.count).toBe('4');
  });

  it('does not overwrite decimals on conflict', async () => {
    await testSql`UPDATE fiat_currencies SET decimals = 99 WHERE code = 'USD'`;
    await seedReference();
    const [row] = await testSql<[{ decimals: number }]>`SELECT decimals FROM fiat_currencies WHERE code = 'USD'`;
    expect(row?.decimals).toBe(99);
    await testSql`UPDATE fiat_currencies SET decimals = 2 WHERE code = 'USD'`;
  });

  it('does not re-enable a manually-disabled currency', async () => {
    await testSql`UPDATE fiat_currencies SET is_enabled = false WHERE code = 'JPY'`;
    await seedReference();
    const [row] = await testSql<[{ is_enabled: boolean }]>`SELECT is_enabled FROM fiat_currencies WHERE code = 'JPY'`;
    expect(row?.is_enabled).toBe(false);
    await testSql`UPDATE fiat_currencies SET is_enabled = true WHERE code = 'JPY'`;
  });
});

describe('reference - currency lookups', () => {
  it('lists 10 enabled currencies', async () => {
    const currencies = await listEnabledCurrencies();
    expect(currencies).toHaveLength(10);
    const codes = currencies.map((c) => c.code).sort();
    expect(codes).toEqual(
      ['BRL', 'EUR', 'GBP', 'GHS', 'INR', 'JPY', 'KES', 'NGN', 'USD', 'ZAR'],
    );
  });

  it('returns USD with decimals = 2', async () => {
    const usd = await getCurrency('USD');
    expect(usd.decimals).toBe(2);
    expect(usd.symbol).toBe('$');
  });

  it('returns JPY with decimals = 0', async () => {
    const jpy = await getCurrency('JPY');
    expect(jpy.decimals).toBe(0);
  });

  it('throws for an unknown currency', async () => {
    await expect(getCurrency('ZZZ')).rejects.toThrow(/unknown currency/);
  });

  it('requireEnabledCurrency throws for a disabled currency', async () => {
    await testSql`UPDATE fiat_currencies SET is_enabled = false WHERE code = 'EUR'`;
    await expect(requireEnabledCurrency('EUR')).rejects.toThrow(/disabled/);
    await testSql`UPDATE fiat_currencies SET is_enabled = true WHERE code = 'EUR'`;
  });
});

describe('reference - token lookups', () => {
  it('lists 4 enabled tokens across both networks', async () => {
    const tokens = await listEnabledTokens();
    expect(tokens).toHaveLength(4);
  });

  it('filters by network', async () => {
    const mainnet = await listEnabledTokens({ network: 'mainnet-beta' });
    const devnet = await listEnabledTokens({ network: 'devnet' });
    expect(mainnet).toHaveLength(2);
    expect(devnet).toHaveLength(2);
  });

  it('finds mainnet USDC by mint', async () => {
    const usdc = await getTokenByMint({
      network: 'mainnet-beta',
      mintAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    });
    expect(usdc).not.toBeNull();
    expect(usdc?.symbol).toBe('USDC');
    expect(usdc?.decimals).toBe(6);
    expect(usdc?.isStablecoin).toBe(true);
  });

  it('returns null for an unknown mint', async () => {
    const token = await getTokenByMint({
      network: 'mainnet-beta',
      mintAddress: '11111111111111111111111111111111',
    });
    expect(token).toBeNull();
  });

  it('requireEnabledTokenByMint throws for a disabled token', async () => {
    await testSql`UPDATE payment_tokens SET is_enabled = false WHERE symbol = 'USDC' AND network = 'mainnet-beta'`;
    await expect(
      requireEnabledTokenByMint({
        network: 'mainnet-beta',
        mintAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      }),
    ).rejects.toThrow(/disabled/);
    await testSql`UPDATE payment_tokens SET is_enabled = true WHERE symbol = 'USDC' AND network = 'mainnet-beta'`;
  });
});
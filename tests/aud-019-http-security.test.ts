import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { StaticPriceProvider } from '../src/pricing/static.js';
import { seedReference } from '../src/reference/service.js';
import { FixtureSolanaRpc } from '../src/solana/rpc-fixture.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const FIXED_BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const provider = new StaticPriceProvider({ 'usd-coin:USD': { rate: '1' } });

let app: FastifyInstance;

beforeAll(async () => {
  await seedReference();
  app = await buildApp({
    logLevel: 'silent',
    provider,
    rpc: new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    }),
    enableRateLimit: false,
  });
});
afterAll(async () => {
  await app.close();
  await testSql.end();
});

describe('AUD-019: security headers (helmet)', () => {
  it('sets X-Content-Type-Options', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('sets X-Frame-Options', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['x-frame-options']).toBeDefined();
  });

  it('does NOT set Content-Security-Policy (API, not HTML)', async () => {
    // We explicitly disable CSP because this is a JSON API; no HTML renders.
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['content-security-policy']).toBeUndefined();
  });

  it('sets Referrer-Policy (helmet default)', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['referrer-policy']).toBeDefined();
  });
});

describe('AUD-019: CORS credentials disabled', () => {
  it('does NOT echo Access-Control-Allow-Credentials', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://localhost:3000' },
    });
    // The audit requires removing credentials: true (Bearer tokens, not
    // cookies). With credentials: false, this header must not be set.
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('allows configured origin', async () => {
    const origin = Array.isArray(config.CORS_ORIGIN)
      ? config.CORS_ORIGIN[0]
      : config.CORS_ORIGIN;
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: origin as string },
    });
    expect(res.headers['access-control-allow-origin']).toBe(origin);
  });
});

describe('AUD-019: config accepts comma-separated CORS origins', () => {
  it('splits CORS_ORIGIN into an array', () => {
    // Config parsing already happened at module load. Verify shape.
    expect(Array.isArray(config.CORS_ORIGIN)).toBe(true);
    expect((config.CORS_ORIGIN as unknown as string[]).length).toBeGreaterThan(0);
  });
});
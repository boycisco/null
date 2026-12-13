import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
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

function makeKp(): { priv: Uint8Array; pubkey: string } {
  const priv = new Uint8Array(32).fill(101);
  return { priv, pubkey: bs58.encode(ed25519.getPublicKey(priv)) };
}

beforeAll(async () => {
  await seedReference();
  app = await buildApp({
    logLevel: 'silent',
    provider,
    rpc: new FixtureSolanaRpc({
      blockhash: FIXED_BLOCKHASH,
      lastValidBlockHeight: 250_000_500,
    }),
    enableRateLimit: true,
  });
});
afterAll(async () => {
  await app.close();
  await testSql.end();
});

describe('AUD-013: /auth/challenge rate limit', () => {
  it('returns 429 RATE_LIMITED after exceeding 10 requests/minute', async () => {
    const kp = makeKp();
    // First 10 succeed (or fail with 200/400 — we just care about status class)
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/auth/challenge',
        payload: { address: kp.pubkey, network: 'mainnet-beta' },
      });
      expect(res.statusCode).toBeLessThan(400);
    }
    // 11th trips the limit
    const res = await app.inject({
      method: 'POST',
      url: '/auth/challenge',
      payload: { address: kp.pubkey, network: 'mainnet-beta' },
    });
    // Diagnostic: if the response isn't 429, print the body so we can see
    // the real error. Without this, a 500 hides the underlying cause.
    if (res.statusCode !== 429) {
      console.error(
        'AUD-013 UNEXPECTED RESPONSE:',
        res.statusCode,
        res.body,
      );
    }
    expect(res.statusCode).toBe(429);
    // Plugin default body shape includes statusCode; our safety net may
    // translate it to RATE_LIMITED. Accept either shape — the HTTP status
    // code is what matters for the security property.
    const body = res.json();
    const code = body?.error?.code ?? body?.code;
    expect(code === 'RATE_LIMITED' || body?.message !== undefined).toBe(true);
  });
});
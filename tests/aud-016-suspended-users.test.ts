import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
let seed = 200;

function makeKp(): {
  priv: Uint8Array;
  pubkey: string;
  sign: (m: string) => string;
} {
  seed++;
  const priv = new Uint8Array(32).fill(seed);
  const pubkey = bs58.encode(ed25519.getPublicKey(priv));
  return {
    priv,
    pubkey,
    sign: (m: string) =>
      bs58.encode(ed25519.sign(new TextEncoder().encode(m), priv)),
  };
}

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE users, pricing_snapshots CASCADE`;
}

interface Authed {
  sessionToken: string;
  userId: string;
  kp: { priv: Uint8Array; pubkey: string; sign: (m: string) => string };
}

async function signUpActive(): Promise<Authed> {
  const kp = makeKp();
  const ch = await app.inject({
    method: 'POST',
    url: '/auth/challenge',
    payload: { address: kp.pubkey, network: 'mainnet-beta' },
  });
  const { message, nonce } = ch.json();
  const v = await app.inject({
    method: 'POST',
    url: '/auth/verify',
    payload: {
      address: kp.pubkey,
      network: 'mainnet-beta',
      nonce,
      signatureBase58: kp.sign(message),
    },
  });
  return {
    sessionToken: v.json().sessionToken,
    userId: v.json().userId,
    kp,
  };
}

beforeAll(async () => {
  await seedReference();
  await cleanState();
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
afterEach(cleanState);
afterAll(async () => {
  await app.close();
  await testSql.end();
});

describe('AUD-016: suspended user enforcement', () => {
  it('REGRESSION: rejects an existing session after users.status = suspended', async () => {
    const a = await signUpActive();

    // Confirm the session works today.
    const before = await app.inject({
      method: 'GET',
      url: '/merchants',
      headers: { authorization: `Bearer ${a.sessionToken}` },
    });
    expect(before.statusCode).toBe(200);

    // Suspend the account.
    await testSql`UPDATE users SET status = 'suspended' WHERE id = ${a.userId}`;

    // Same session token must now fail.
    const after = await app.inject({
      method: 'GET',
      url: '/merchants',
      headers: { authorization: `Bearer ${a.sessionToken}` },
    });
    expect(after.statusCode).toBe(401);
    expect(after.json().error.code).toBe('ACCOUNT_INACTIVE');
  });

  it('REGRESSION: refuses to issue a NEW session for a suspended user', async () => {
    const a = await signUpActive();
    await testSql`UPDATE users SET status = 'suspended' WHERE id = ${a.userId}`;

    // Try to sign up again with the same wallet.
    const ch = await app.inject({
      method: 'POST',
      url: '/auth/challenge',
      payload: { address: a.kp.pubkey, network: 'mainnet-beta' },
    });
    const { message, nonce } = ch.json();
    const v = await app.inject({
      method: 'POST',
      url: '/auth/verify',
      payload: {
        address: a.kp.pubkey,
        network: 'mainnet-beta',
        nonce,
        signatureBase58: a.kp.sign(message),
      },
    });
    expect(v.statusCode).toBe(401);
    expect(v.json().error.code).toBe('ACCOUNT_INACTIVE');
  });

  it('allows active users normally (no false positive)', async () => {
    const a = await signUpActive();
    const res = await app.inject({
      method: 'GET',
      url: '/merchants',
      headers: { authorization: `Bearer ${a.sessionToken}` },
    });
    expect(res.statusCode).toBe(200);
  });
});
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import type { SolanaRpc } from '../src/solana/rpc.js';
import { NoopSolanaRpc } from '../src/solana/rpc-stub.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

let app: FastifyInstance;

async function cleanState(): Promise<void> {
  await testSql`DELETE FROM merchant_wallets`;
  await testSql`DELETE FROM merchants`;
  await testSql`DELETE FROM wallet_challenges`;
  await testSql`DELETE FROM users`;
}

function makeKeypair(seed: number) {
  const priv = new Uint8Array(32).fill(seed);
  const pub = ed25519.getPublicKey(priv);
  const address = bs58.encode(pub);
  const sign = (message: string) =>
    bs58.encode(ed25519.sign(new TextEncoder().encode(message), priv));
  return { address, sign };
}

class FakeRpc extends NoopSolanaRpc {
  constructor(private readonly result: boolean | null) {
    super();
  }
  override async getAccountExists(_address: string): Promise<boolean | null> {
    return this.result;
  }
}

function fakeRpc(result: boolean | null): SolanaRpc {
  return new FakeRpc(result);
}

async function loginAs(address: string, sign: (m: string) => string): Promise<string> {
  const challenge = await app.inject({
    method: 'POST',
    url: '/auth/challenge',
    payload: { address, network: 'mainnet-beta' },
  });
  expect(challenge.statusCode).toBe(200);
  const { message, nonce } = challenge.json();
  const sig = sign(message);
  const verify = await app.inject({
    method: 'POST',
    url: '/auth/verify',
    payload: { address, network: 'mainnet-beta', nonce, signatureBase58: sig },
  });
  expect(verify.statusCode).toBe(200);
  return verify.json().sessionToken;
}

beforeAll(async () => {
  await cleanState();
  app = await buildApp({ rpc: fakeRpc(true), logLevel: 'silent' });
});
afterEach(cleanState);
afterAll(async () => {
  await app.close();
  await testSql.end();
});

describe('http - auth', () => {
  it('issues a challenge', async () => {
    const kp = makeKeypair(1);
    const res = await app.inject({
      method: 'POST',
      url: '/auth/challenge',
      payload: { address: kp.address, network: 'mainnet-beta' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.nonce).toBeTruthy();
    expect(body.message).toContain(kp.address);
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('verifies a signed challenge and issues a session', async () => {
    const kp = makeKeypair(2);
    const token = await loginAs(kp.address, kp.sign);
    expect(token).toBeTruthy();
  });

  it('rejects replay of a consumed challenge', async () => {
    const kp = makeKeypair(3);
    const challenge = await app.inject({
      method: 'POST',
      url: '/auth/challenge',
      payload: { address: kp.address, network: 'mainnet-beta' },
    });
    const { message, nonce } = challenge.json();
    const sig = kp.sign(message);
    const first = await app.inject({
      method: 'POST',
      url: '/auth/verify',
      payload: { address: kp.address, network: 'mainnet-beta', nonce, signatureBase58: sig },
    });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({
      method: 'POST',
      url: '/auth/verify',
      payload: { address: kp.address, network: 'mainnet-beta', nonce, signatureBase58: sig },
    });
    expect(second.statusCode).toBe(401);
    expect(second.json().error.code).toBe('CHALLENGE_CONSUMED');
  });

  it('rejects invalid challenge body (missing network)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/challenge',
      payload: { address: 'x' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('logout with a valid session returns 204 and invalidates it', async () => {
    const kp = makeKeypair(4);
    const token = await loginAs(kp.address, kp.sign);
    const out = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(out.statusCode).toBe(204);

    const check = await app.inject({
      method: 'GET',
      url: '/merchants',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(check.statusCode).toBe(401);
  });
});

describe('http - auth guards', () => {
  it('rejects requests with no bearer token', async () => {
    const res = await app.inject({ method: 'GET', url: '/merchants' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects requests with an invalid bearer token', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/merchants',
      headers: { authorization: 'Bearer not-a-real-token' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('http - merchants CRUD', () => {
  it('creates and lists a merchant', async () => {
    const kp = makeKeypair(5);
    const token = await loginAs(kp.address, kp.sign);

    const create = await app.inject({
      method: 'POST',
      url: '/merchants',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Test Shop' },
    });
    expect(create.statusCode).toBe(201);
    const merchant = create.json();
    expect(merchant.slug).toBe('test-shop');

    const list = await app.inject({
      method: 'GET',
      url: '/merchants',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().merchants).toHaveLength(1);
  });

  it('returns 404 when accessing another user merchant', async () => {
    const kpA = makeKeypair(6);
    const kpB = makeKeypair(7);
    const tokenA = await loginAs(kpA.address, kpA.sign);
    const tokenB = await loginAs(kpB.address, kpB.sign);

    const create = await app.inject({
      method: 'POST',
      url: '/merchants',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { name: 'A Shop' },
    });
    const id = create.json().id;

    const get = await app.inject({
      method: 'GET',
      url: `/merchants/${id}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(get.statusCode).toBe(404);
  });

  it('updates a merchant', async () => {
    const kp = makeKeypair(8);
    const token = await loginAs(kp.address, kp.sign);
    const create = await app.inject({
      method: 'POST',
      url: '/merchants',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Before' },
    });
    const id = create.json().id;
    const patch = await app.inject({
      method: 'PATCH',
      url: `/merchants/${id}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'After' },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().name).toBe('After');
  });
});

describe('http - settlement wallets', () => {
  it('attaches and lists a verified wallet', async () => {
    const kp = makeKeypair(9);
    const token = await loginAs(kp.address, kp.sign);

    const create = await app.inject({
      method: 'POST',
      url: '/merchants',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Wallet Shop' },
    });
    const id = create.json().id;

    const attach = await app.inject({
      method: 'POST',
      url: `/merchants/${id}/settlement-wallets`,
      headers: { authorization: `Bearer ${token}` },
      payload: { address: kp.address, network: 'mainnet-beta' },
    });
    expect(attach.statusCode).toBe(201);
    expect(attach.json().usdcAtaStatus).toBe('exists');

    const list = await app.inject({
      method: 'GET',
      url: `/merchants/${id}/settlement-wallets`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().wallets).toHaveLength(1);
    expect(list.json().wallets[0].address).toBe(kp.address);
  });

  it('rejects attaching an unverified wallet', async () => {
    const owner = makeKeypair(10);
    const other = makeKeypair(11);
    const token = await loginAs(owner.address, owner.sign);

    const create = await app.inject({
      method: 'POST',
      url: '/merchants',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Test' },
    });
    const id = create.json().id;

    const attach = await app.inject({
      method: 'POST',
      url: `/merchants/${id}/settlement-wallets`,
      headers: { authorization: `Bearer ${token}` },
      payload: { address: other.address, network: 'mainnet-beta' },
    });
    expect(attach.statusCode).toBe(400);
    expect(attach.json().error.message).toMatch(/verified/);
  });
});
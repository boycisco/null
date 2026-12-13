import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import postgres from 'postgres';
import { config } from '../src/config.js';
import {
  createChallenge,
  verifyAndConsumeChallenge,
} from '../src/identity/challenge.js';
import { hashNonce } from '../src/identity/nonce.js';
import {
  createSession,
  findOrCreateUserForWallet,
  revokeSession,
  verifySessionToken,
} from '../src/identity/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

// Clean DB state between tests. users cascades to sessions and user_wallets.
async function cleanState(): Promise<void> {
  await testSql`DELETE FROM wallet_challenges`;
  await testSql`DELETE FROM users`;
}

beforeAll(cleanState);
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

function makeKeypair(seed: number): { address: string; sign: (message: string) => string } {
  const priv = new Uint8Array(32).fill(seed);
  const pub = ed25519.getPublicKey(priv);
  const address = bs58.encode(pub);
  const sign = (message: string) =>
    bs58.encode(ed25519.sign(new TextEncoder().encode(message), priv));
  return { address, sign };
}

// A valid base58 address that we can use as a "second wallet" without needing a keypair.
const OTHER_WALLET = 'So11111111111111111111111111111111111111112';

describe('identity.challenge - happy path and single-use', () => {
  it('issues a challenge, verifies the signature, and consumes it', async () => {
    const kp = makeKeypair(1);
    const { nonce, message } = await createChallenge({
      address: kp.address,
      network: 'mainnet-beta',
    });
    const signatureBase58 = kp.sign(message);

    const verified = await verifyAndConsumeChallenge({
      address: kp.address,
      network: 'mainnet-beta',
      nonce,
      signatureBase58,
    });
    expect(verified.walletAddress).toBe(kp.address);
    expect(verified.network).toBe('mainnet-beta');
  });

  it('rejects replay of a consumed challenge', async () => {
    const kp = makeKeypair(2);
    const { nonce, message } = await createChallenge({
      address: kp.address,
      network: 'mainnet-beta',
    });
    const signatureBase58 = kp.sign(message);

    await verifyAndConsumeChallenge({
      address: kp.address,
      network: 'mainnet-beta',
      nonce,
      signatureBase58,
    });

    await expect(
      verifyAndConsumeChallenge({
        address: kp.address,
        network: 'mainnet-beta',
        nonce,
        signatureBase58,
      }),
    ).rejects.toThrow(/consumed/i);
  });

  it('rejects an expired challenge', async () => {
    const kp = makeKeypair(3);
    const { nonce, message } = await createChallenge({
      address: kp.address,
      network: 'mainnet-beta',
    });
    const signatureBase58 = kp.sign(message);

    await testSql`UPDATE wallet_challenges SET expires_at = NOW() - interval '1 second' WHERE nonce_hash = ${hashNonce(nonce)}`;

    await expect(
      verifyAndConsumeChallenge({
        address: kp.address,
        network: 'mainnet-beta',
        nonce,
        signatureBase58,
      }),
    ).rejects.toThrow(/expired/i);
  });
});

describe('identity.challenge - negative cases', () => {
  it('rejects a signature by the wrong key', async () => {
    const kpA = makeKeypair(4);
    const kpB = makeKeypair(5);
    const { nonce, message } = await createChallenge({
      address: kpA.address,
      network: 'mainnet-beta',
    });
    const signatureBase58 = kpB.sign(message);

    await expect(
      verifyAndConsumeChallenge({
        address: kpA.address,
        network: 'mainnet-beta',
        nonce,
        signatureBase58,
      }),
    ).rejects.toThrow(/invalid signature/i);
  });

  it('rejects when the presented address does not match the challenge', async () => {
    const kpA = makeKeypair(6);
    const kpB = makeKeypair(7);
    const { nonce, message } = await createChallenge({
      address: kpA.address,
      network: 'mainnet-beta',
    });
    const signatureBase58 = kpA.sign(message);

    await expect(
      verifyAndConsumeChallenge({
        address: kpB.address,
        network: 'mainnet-beta',
        nonce,
        signatureBase58,
      }),
    ).rejects.toThrow(/mismatch/i);
  });

  it('rejects an unknown nonce', async () => {
    const kp = makeKeypair(8);
    await expect(
      verifyAndConsumeChallenge({
        address: kp.address,
        network: 'mainnet-beta',
        nonce: 'So11111111111111111111111111111111111111112',
        signatureBase58: 'x'.repeat(88),
      }),
    ).rejects.toThrow(/not found/i);
  });

  it('under concurrent consume, exactly one caller succeeds', async () => {
    const kp = makeKeypair(9);
    const { nonce, message } = await createChallenge({
      address: kp.address,
      network: 'mainnet-beta',
    });
    const signatureBase58 = kp.sign(message);

    const results = await Promise.allSettled([
      verifyAndConsumeChallenge({
        address: kp.address,
        network: 'mainnet-beta',
        nonce,
        signatureBase58,
      }),
      verifyAndConsumeChallenge({
        address: kp.address,
        network: 'mainnet-beta',
        nonce,
        signatureBase58,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });
});

describe('identity.service - sessions', () => {
  it('creates, verifies, and revokes a session', async () => {
    const { userId } = await findOrCreateUserForWallet({
      address: OTHER_WALLET,
      network: 'mainnet-beta',
    });
    const { token } = await createSession({ userId });

    const verified = await verifySessionToken(token);
    expect(verified.userId).toBe(userId);

    await revokeSession(verified.sessionId);
    await expect(verifySessionToken(token)).rejects.toThrow(/revoked/i);
  });

  it('rejects an expired session', async () => {
    const { userId } = await findOrCreateUserForWallet({
      address: OTHER_WALLET,
      network: 'mainnet-beta',
    });
    const { token } = await createSession({ userId });
    await testSql`UPDATE sessions SET expires_at = NOW() - interval '1 second'`;
    await expect(verifySessionToken(token)).rejects.toThrow(/expired/i);
  });

  it('rejects an unknown session token', async () => {
    await expect(verifySessionToken('nobody-knows-this-token')).rejects.toThrow(/not found/i);
  });
});

describe('identity.service - user creation', () => {
  it('reuses the same user for a repeated wallet', async () => {
    const a = await findOrCreateUserForWallet({ address: OTHER_WALLET, network: 'mainnet-beta' });
    const b = await findOrCreateUserForWallet({ address: OTHER_WALLET, network: 'mainnet-beta' });
    expect(a.userId).toBe(b.userId);
  });

  it('creates different users for different wallets', async () => {
    const a = await findOrCreateUserForWallet({ address: OTHER_WALLET, network: 'mainnet-beta' });
    const b = await findOrCreateUserForWallet({
      address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      network: 'mainnet-beta',
    });
    expect(a.userId).not.toBe(b.userId);
  });
});
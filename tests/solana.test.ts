import { describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import bs58 from 'bs58';
import { isValidAddress, assertValidAddress } from '../src/solana/address.js';
import { verifyWalletSignature } from '../src/solana/signature.js';
import { deriveAta } from '../src/solana/usdc-account.js';

// Real, well-known Solana addresses (public knowledge, no funds)
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const SOL_MINT = 'So11111111111111111111111111111111111111112';

describe('solana.address', () => {
  it('accepts real addresses', () => {
    expect(isValidAddress(USDC_MINT)).toBe(true);
    expect(isValidAddress(SOL_MINT)).toBe(true);
    expect(isValidAddress(SYSTEM_PROGRAM)).toBe(true);
  });

  it('rejects garbage', () => {
    expect(isValidAddress('')).toBe(false);
    expect(isValidAddress('not-base58-!!!!')).toBe(false);
    expect(isValidAddress('0OIl')).toBe(false);
    expect(isValidAddress('abc')).toBe(false);
    expect(isValidAddress('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz')).toBe(false);
  });

  it('assertValidAddress throws on bad input', () => {
    expect(() => assertValidAddress('nope', 'wallet')).toThrow(/invalid Solana wallet/);
  });
});

describe('solana.signature', () => {
  it('verifies a real ed25519 signature', () => {
    const priv = new Uint8Array(32).fill(7);
    const pub = ed25519.getPublicKey(priv);
    const address = bs58.encode(pub);
    const message = 'Sign in to null: nonce=abc123';
    const sig = ed25519.sign(new TextEncoder().encode(message), priv);
    const signatureBase58 = bs58.encode(sig);

    expect(
      verifyWalletSignature({ address, message, signatureBase58 }),
    ).toBe(true);
  });

  it('rejects when the message was tampered with', () => {
    const priv = new Uint8Array(32).fill(7);
    const address = bs58.encode(ed25519.getPublicKey(priv));
    const original = 'Sign in to null: nonce=abc123';
    const tampered = 'Sign in to null: nonce=abc124';
    const sig = ed25519.sign(new TextEncoder().encode(original), priv);
    const signatureBase58 = bs58.encode(sig);

    expect(
      verifyWalletSignature({ address, message: tampered, signatureBase58 }),
    ).toBe(false);
  });

  it('rejects when signed by a different key', () => {
    const privA = new Uint8Array(32).fill(7);
    const privB = new Uint8Array(32).fill(8);
    const addressA = bs58.encode(ed25519.getPublicKey(privA));
    const message = 'hello';
    const sig = ed25519.sign(new TextEncoder().encode(message), privB);
    const signatureBase58 = bs58.encode(sig);

    expect(
      verifyWalletSignature({ address: addressA, message, signatureBase58 }),
    ).toBe(false);
  });

  it('rejects malformed signatures', () => {
    const priv = new Uint8Array(32).fill(7);
    const address = bs58.encode(ed25519.getPublicKey(priv));
    expect(
      verifyWalletSignature({ address, message: 'x', signatureBase58: 'not-base58!' }),
    ).toBe(false);
    expect(
      verifyWalletSignature({ address, message: 'x', signatureBase58: 'abc' }),
    ).toBe(false);
  });
});

describe('solana.usdc-account', () => {
  // Two distinct well-known valid addresses used as owners.
  // Determinism and difference are what we're testing — not curve status.
  const OWNER_A = SOL_MINT;   // wrapped SOL mint (32-byte valid address)
  const OWNER_B = USDC_MINT;  // USDC mint (32-byte valid address)

  it('derives a deterministic ATA', async () => {
    const a = await deriveAta({ mint: USDC_MINT, owner: OWNER_A });
    const b = await deriveAta({ mint: USDC_MINT, owner: OWNER_A });
    expect(a).toBe(b);
    expect(isValidAddress(a)).toBe(true);
  });

  it('produces different ATAs for different owners', async () => {
    const a = await deriveAta({ mint: USDC_MINT, owner: OWNER_A });
    const b = await deriveAta({ mint: USDC_MINT, owner: OWNER_B });
    expect(a).not.toBe(b);
  });

  it('throws on invalid mint or owner', async () => {
    await expect(deriveAta({ mint: 'nope', owner: OWNER_A })).rejects.toThrow();
    await expect(deriveAta({ mint: USDC_MINT, owner: 'nope' })).rejects.toThrow();
  });
});
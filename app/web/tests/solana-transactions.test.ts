import { describe, expect, it, vi } from 'vitest';
import bs58 from 'bs58';
import {
  base64ToBytes,
  bytesToBase64,
  isValidSolanaAddress,
  isWalletRejectionError,
  signExactUtf8Message,
} from '@/lib/solana/transactions';

describe('Solana transaction & message signing helpers', () => {
  it('roundtrips bytes to base64 accurately', () => {
    const input = new Uint8Array([0, 1, 2, 127, 128, 255]);
    const encoded = bytesToBase64(input);
    const decoded = base64ToBytes(encoded);
    expect(Array.from(decoded)).toEqual(Array.from(input));
  });

  it('validates base58 Solana public keys', () => {
    expect(isValidSolanaAddress('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')).toBe(true);
    expect(isValidSolanaAddress('not-a-solana-address')).toBe(false);
    expect(isValidSolanaAddress('')).toBe(false);
  });

  it('detects wallet rejection errors reliably', () => {
    const err = new Error('User rejected the request.');
    expect(isWalletRejectionError(err)).toBe(true);
    expect(isWalletRejectionError(new Error('Network timeout'))).toBe(false);
  });

  it('signs exact UTF-8 bytes of backend challenge messages and returns base58', async () => {
    const challengeMessage =
      'null authentication\n\nAddress: 11111111111111111111111111111111\nNonce: abc';
    const fakeSig = new Uint8Array(64).fill(7);
    const mockSign = vi.fn().mockResolvedValue(fakeSig);

    const result = await signExactUtf8Message(challengeMessage, mockSign);
    expect(mockSign).toHaveBeenCalledTimes(1);
    const passedBytes = mockSign.mock.calls[0][0] as Uint8Array;
    expect(new TextDecoder().decode(passedBytes)).toBe(challengeMessage);
    expect(result).toBe(bs58.encode(fakeSig));
  });
});

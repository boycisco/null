import { describe, expect, it } from 'vitest';
import { defaultSolanaRpcUrl } from '../src/config.js';

describe('defaultSolanaRpcUrl (AUD-007)', () => {
  it('returns the devnet RPC for devnet cluster', () => {
    expect(defaultSolanaRpcUrl('devnet')).toBe('https://api.devnet.solana.com');
  });

  it('returns the mainnet-beta RPC for mainnet-beta cluster', () => {
    expect(defaultSolanaRpcUrl('mainnet-beta')).toBe(
      'https://api.mainnet-beta.solana.com',
    );
  });

  it('regression AUD-007: mainnet-beta must never resolve to a devnet URL', () => {
    const url = defaultSolanaRpcUrl('mainnet-beta');
    expect(url).not.toContain('devnet');
    expect(url).toContain('mainnet-beta');
  });
});
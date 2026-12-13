import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  resetReconcileCooldown,
  shouldReconcile,
} from '../src/payments/reconcile-cooldown.js';

afterEach(() => resetReconcileCooldown());

// =============================================================================
// AUD-021: reconcile cooldown
// =============================================================================

describe('AUD-021: reconcile cooldown gate', () => {
  it('returns true for the first call on a fresh key', () => {
    expect(shouldReconcile('attempt:abc')).toBe(true);
  });

  it('returns false for a second call within the cooldown window', () => {
    expect(shouldReconcile('attempt:abc')).toBe(true);
    expect(shouldReconcile('attempt:abc')).toBe(false);
    expect(shouldReconcile('attempt:abc')).toBe(false);
  });

  it('tracks keys independently (one attempt does not block another)', () => {
    expect(shouldReconcile('attempt:a')).toBe(true);
    expect(shouldReconcile('attempt:b')).toBe(true);
    expect(shouldReconcile('attempt:a')).toBe(false);
    expect(shouldReconcile('attempt:b')).toBe(false);
  });

  it('distinguishes attempt vs refund namespace', () => {
    expect(shouldReconcile('attempt:x')).toBe(true);
    expect(shouldReconcile('refund:x')).toBe(true);
  });

  it('resetReconcileCooldown(key) clears only that key', () => {
    shouldReconcile('k1');
    shouldReconcile('k2');
    resetReconcileCooldown('k1');
    expect(shouldReconcile('k1')).toBe(true);
    expect(shouldReconcile('k2')).toBe(false);
  });

  it('resetReconcileCooldown() clears everything', () => {
    shouldReconcile('k1');
    shouldReconcile('k2');
    resetReconcileCooldown();
    expect(shouldReconcile('k1')).toBe(true);
    expect(shouldReconcile('k2')).toBe(true);
  });

  it('honors custom cooldownMs', () => {
    // 0ms cooldown → every call passes
    expect(shouldReconcile('c', 0)).toBe(true);
    expect(shouldReconcile('c', 0)).toBe(true);
  });
});

describe('AUD-021: cooldown wired into polling routes', () => {
  it('GET /pay attempts uses shouldReconcile', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/routes/pay.ts'),
      'utf8',
    );
    expect(src).toContain('shouldReconcile');
    expect(src).toMatch(/shouldReconcile\(`attempt:\$\{attemptId\}`\)/);
  });

  it('GET /refunds uses shouldReconcile', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/routes/refunds.ts'),
      'utf8',
    );
    expect(src).toContain('shouldReconcile');
    expect(src).toMatch(/shouldReconcile\(`refund:\$\{id\}`\)/);
  });
});

// =============================================================================
// AUD-022: fetch timeouts
// =============================================================================

describe('AUD-022: bounded fetch timeouts', () => {
  it('rpc-web3js.ts sets AbortSignal.timeout on getTransaction fetch', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/solana/rpc-web3js.ts'),
      'utf8',
    );
    // The getTransaction body sets `signal: AbortSignal.timeout(10_000)`.
    expect(src).toMatch(/signal:\s*AbortSignal\.timeout\(10_000\)/);
  });

  it('rpc-web3js.ts sets AbortSignal.timeout on getAddressLookupTable fetch', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/solana/rpc-web3js.ts'),
      'utf8',
    );
    // Both fetch calls must carry a signal — count occurrences.
    const matches = src.match(/signal:\s*AbortSignal\.timeout\(10_000\)/g);
    expect(matches).not.toBeNull();
    expect(matches!.length).toBeGreaterThanOrEqual(2);
  });

  it('jupiter.ts sets AbortSignal.timeout on both /quote and /swap-instructions', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/swaps/jupiter.ts'),
      'utf8',
    );
    const matches = src.match(/signal:\s*AbortSignal\.timeout\(10_000\)/g);
    expect(matches).not.toBeNull();
    expect(matches!.length).toBeGreaterThanOrEqual(2);
  });
});
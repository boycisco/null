import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { config } from '../src/config.js';
import { canonicalJson } from '../src/idempotency/canonical.js';
import { claim, releaseClaim } from '../src/idempotency/service.js';

const testSql = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });

async function cleanState(): Promise<void> {
  await testSql`TRUNCATE idempotency_keys CASCADE`;
}

beforeAll(cleanState);
afterEach(cleanState);
afterAll(async () => {
  await testSql.end();
});

describe('canonicalJson', () => {
  it('sorts object keys', () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });
  it('preserves array order', () => {
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
  });
  it('handles nested structures', () => {
    expect(canonicalJson({ x: { b: 2, a: 1 } })).toBe('{"x":{"a":1,"b":2}}');
  });
  it('handles null', () => {
    expect(canonicalJson(null)).toBe('null');
  });
  it('rejects non-finite numbers', () => {
    expect(() => canonicalJson(Infinity)).toThrow();
  });
});

describe('idempotency service - claim', () => {
  it('first claim wins', async () => {
    const r = await claim({ scope: 'test', keyHash: 'k1', requestHash: 'r1' });
    expect(r.kind).toBe('claimed');
  });

  it('second claim with same body sees in_flight or replays', async () => {
    const first = await claim({ scope: 'test', keyHash: 'k2', requestHash: 'r2' });
    expect(first.kind).toBe('claimed');
    // No response recorded yet, so the second claim will poll and time out.
    // Use a short-circuit: update the row to be completed to test replay.
    if (first.kind === 'claimed') {
      await testSql`UPDATE idempotency_keys SET response_status = 201, response_body = '{"x":1}'::jsonb WHERE id = ${first.rowId}`;
    }
    const second = await claim({ scope: 'test', keyHash: 'k2', requestHash: 'r2' });
    expect(second.kind).toBe('replay');
    if (second.kind === 'replay') {
      expect(second.statusCode).toBe(201);
      expect(second.body).toEqual({ x: 1 });
    }
  });

  it('different body → mismatch', async () => {
    const first = await claim({ scope: 'test', keyHash: 'k3', requestHash: 'r3' });
    expect(first.kind).toBe('claimed');
    if (first.kind === 'claimed') {
      await testSql`UPDATE idempotency_keys SET response_status = 201, response_body = '{}'::jsonb WHERE id = ${first.rowId}`;
    }
    const second = await claim({ scope: 'test', keyHash: 'k3', requestHash: 'different' });
    expect(second.kind).toBe('mismatch');
  });

  it('releaseClaim frees the slot', async () => {
    const first = await claim({ scope: 'test', keyHash: 'k4', requestHash: 'r4' });
    expect(first.kind).toBe('claimed');
    if (first.kind === 'claimed') {
      await releaseClaim(first.rowId);
    }
    const second = await claim({ scope: 'test', keyHash: 'k4', requestHash: 'r4' });
    expect(second.kind).toBe('claimed');
  });

  it('expired claim is reclaimable', async () => {
    const first = await claim({ scope: 'test', keyHash: 'k5', requestHash: 'r5' });
    expect(first.kind).toBe('claimed');
    await testSql`UPDATE idempotency_keys SET expires_at = NOW() - interval '1 second'`;
    const second = await claim({ scope: 'test', keyHash: 'k5', requestHash: 'r5' });
    expect(second.kind).toBe('claimed');
  });

  it('stale in-flight claim (>60s old, no response) is reclaimable', async () => {
    const first = await claim({ scope: 'test', keyHash: 'k6', requestHash: 'r6' });
    expect(first.kind).toBe('claimed');
    await testSql`UPDATE idempotency_keys SET created_at = NOW() - interval '2 minutes'`;
    const second = await claim({ scope: 'test', keyHash: 'k6', requestHash: 'r6' });
    expect(second.kind).toBe('claimed');
  });

  it('different scopes are independent', async () => {
    const a = await claim({ scope: 'scopeA', keyHash: 'shared', requestHash: 'r' });
    const b = await claim({ scope: 'scopeB', keyHash: 'shared', requestHash: 'r' });
    expect(a.kind).toBe('claimed');
    expect(b.kind).toBe('claimed');
  });
});
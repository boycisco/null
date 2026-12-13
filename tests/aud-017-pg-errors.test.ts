import { describe, expect, it } from 'vitest';
import { mapPgError, pgErrorInfo } from '../src/errors.js';

describe('AUD-017: pgErrorInfo cause-chain walker', () => {
  it('returns code from a direct error object', () => {
    const err = Object.assign(new Error('dupe'), {
      code: '23505',
      constraint_name: 'foo_uq',
    });
    expect(pgErrorInfo(err)).toEqual({ code: '23505', constraint: 'foo_uq' });
  });

  it('walks a wrapped DrizzleQueryError cause chain', () => {
    const pgError = Object.assign(new Error('pg'), {
      code: '23505',
      constraint_name: 'blockchain_transactions_network_signature_uq',
    });
    const drizzleError = Object.assign(new Error('drizzle'), {
      cause: pgError,
    });
    expect(pgErrorInfo(drizzleError)).toEqual({
      code: '23505',
      constraint: 'blockchain_transactions_network_signature_uq',
    });
  });

  it('walks deeply nested causes', () => {
    const deep = Object.assign(new Error('pg'), { code: '23503' });
    const mid = Object.assign(new Error('mid'), { cause: deep });
    const outer = Object.assign(new Error('outer'), { cause: mid });
    expect(pgErrorInfo(outer).code).toBe('23503');
  });

  it('returns {} for non-PG errors', () => {
    expect(pgErrorInfo(new Error('plain'))).toEqual({});
    expect(pgErrorInfo('string error')).toEqual({});
    expect(pgErrorInfo(null)).toEqual({});
  });
});

describe('AUD-017: mapPgError HTTP projection', () => {
  it('maps generic 23505 to 409 CONFLICT', () => {
    const err = Object.assign(new Error('dupe'), {
      code: '23505',
      constraint_name: 'unknown_uq',
    });
    expect(mapPgError(err)).toEqual({
      statusCode: 409,
      code: 'CONFLICT',
      message: 'Resource already exists',
    });
  });

  it('maps blockchain_transactions_network_signature_uq to SIG_ALREADY_USED', () => {
    const err = Object.assign(new Error('dupe'), {
      code: '23505',
      constraint_name: 'blockchain_transactions_network_signature_uq',
    });
    expect(mapPgError(err)).toEqual({
      statusCode: 409,
      code: 'SIG_ALREADY_USED',
      message: 'Transaction signature is already recorded',
    });
  });

  it('maps payment_attempts_quote_uq to QUOTE_ALREADY_CONSUMED', () => {
    const err = Object.assign(new Error('dupe'), {
      code: '23505',
      constraint_name: 'payment_attempts_quote_uq',
    });
    expect(mapPgError(err)?.code).toBe('QUOTE_ALREADY_CONSUMED');
  });

  it('maps 23503 to 409 CONFLICT', () => {
    const err = Object.assign(new Error('fk'), { code: '23503' });
    expect(mapPgError(err)).toEqual({
      statusCode: 409,
      code: 'CONFLICT',
      message: 'Resource is referenced by other records',
    });
  });

  it('returns null for non-PG errors', () => {
    expect(mapPgError(new Error('plain'))).toBeNull();
    expect(mapPgError(undefined)).toBeNull();
  });
});
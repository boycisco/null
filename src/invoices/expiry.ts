import { ValidationError } from '../errors.js';

/** ADR-011 default. */
export const DEFAULT_EXPIRY_SECONDS = 30 * 60;
export const MIN_EXPIRY_SECONDS = 5 * 60;
export const MAX_EXPIRY_SECONDS = 7 * 24 * 60 * 60;

/**
 * Resolve the effective expiry duration for an invoice.
 * Defaults to DEFAULT_EXPIRY_SECONDS when input is undefined.
 * Rejects values outside [MIN, MAX] with a clear error.
 */
export function resolveExpirySeconds(input?: number): number {
  if (input === undefined) return DEFAULT_EXPIRY_SECONDS;
  if (!Number.isInteger(input)) {
    throw new ValidationError(`expirySeconds must be an integer, got ${input}`);
  }
  if (input < MIN_EXPIRY_SECONDS) {
    throw new ValidationError(
      `expirySeconds below minimum (${MIN_EXPIRY_SECONDS}), got ${input}`,
      'EXPIRY_TOO_SHORT',
    );
  }
  if (input > MAX_EXPIRY_SECONDS) {
    throw new ValidationError(
      `expirySeconds above maximum (${MAX_EXPIRY_SECONDS}), got ${input}`,
      'EXPIRY_TOO_LONG',
    );
  }
  return input;
}

export function computeExpiresAt(from: Date, expirySeconds: number): Date {
  return new Date(from.getTime() + expirySeconds * 1000);
}
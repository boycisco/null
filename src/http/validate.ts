import type { z } from 'zod';
import { ValidationError } from '../errors.js';

/**
 * Parse a value against a Zod schema, throwing ValidationError on failure.
 * Keeps handler bodies short and gives callers a stable 400 error code.
 */
export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const message = result.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    throw new ValidationError(message);
  }
  return result.data;
}
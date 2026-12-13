export class AppError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number = 500,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, code = 'VALIDATION_ERROR') {
    super(message, code, 400);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Unauthorized', code = 'UNAUTHORIZED') {
    super(message, code, 401);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Forbidden', code = 'FORBIDDEN') {
    super(message, code, 403);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Not found', code = 'NOT_FOUND') {
    super(message, code, 404);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, code = 'CONFLICT') {
    super(message, code, 409);
  }
}

export class UnsupportedAssetError extends AppError {
  constructor(message: string, code = 'UNSUPPORTED_ASSET') {
    super(message, code, 422);
  }
}

export class StalePriceError extends AppError {
  constructor(message: string, code = 'STALE_PRICE') {
    super(message, code, 503);
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message: string, code = 'SERVICE_UNAVAILABLE') {
    super(message, code, 503);
  }
}

// =============================================================================
// AUD-017: PostgreSQL error mapping
// =============================================================================

interface PgErrorInfo {
  code?: string;
  constraint?: string;
}

/**
 * AUD-017: walk the cause chain (Drizzle wraps PostgresError in
 * DrizzleQueryError) and surface pg code + constraint name. Shared across
 * all services and the central error handler.
 */
export function pgErrorInfo(err: unknown): PgErrorInfo {
  let e: unknown = err;
  for (let depth = 0; depth < 5 && e; depth++) {
    if (typeof e === 'object' && e !== null) {
      const o = e as {
        code?: unknown;
        constraint_name?: unknown;
        cause?: unknown;
      };
      if (typeof o.code === 'string') {
        return {
          code: o.code,
          ...(typeof o.constraint_name === 'string'
            ? { constraint: o.constraint_name }
            : {}),
        };
      }
      e = o.cause;
    } else {
      break;
    }
  }
  return {};
}

/**
 * AUD-017: map a PostgreSQL constraint violation to a clean HTTP response.
 * Returns null when the error is not a recognizable PG constraint failure
 * (caller falls through to 500 for genuinely unexpected errors).
 *
 * Known constraint mappings preserve specific codes (e.g.
 * SIG_ALREADY_USED for the blockchain_transactions signature unique index)
 * so clients can react correctly. Unknown constraints fall through to
 * generic CONFLICT.
 */
export function mapPgError(
  err: unknown,
): { statusCode: number; code: string; message: string } | null {
  const pg = pgErrorInfo(err);

  if (pg.code === '23505') {
    if (pg.constraint === 'blockchain_transactions_network_signature_uq') {
      return {
        statusCode: 409,
        code: 'SIG_ALREADY_USED',
        message: 'Transaction signature is already recorded',
      };
    }
    if (pg.constraint === 'payment_attempts_quote_uq') {
      return {
        statusCode: 409,
        code: 'QUOTE_ALREADY_CONSUMED',
        message: 'This quote has already been used to create a payment attempt',
      };
    }
    if (pg.constraint === 'payment_attempts_one_active_per_invoice_uq') {
      return {
        statusCode: 409,
        code: 'ACTIVE_ATTEMPT_EXISTS',
        message: 'Another payment attempt is already active for this invoice',
      };
    }
    return {
      statusCode: 409,
      code: 'CONFLICT',
      message: 'Resource already exists',
    };
  }

  if (pg.code === '23503') {
    return {
      statusCode: 409,
      code: 'CONFLICT',
      message: 'Resource is referenced by other records',
    };
  }

  return null;
}
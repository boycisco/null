import { ENV } from '@/lib/config/env';
import type { ApiErrorCode } from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly retryAfterSeconds: number | null;
  readonly isNetworkError: boolean;

  constructor(params: {
    status: number;
    code: ApiErrorCode;
    message: string;
    retryAfterSeconds?: number | null;
    isNetworkError?: boolean;
  }) {
    super(params.message);
    this.name = 'ApiError';
    this.status = params.status;
    this.code = params.code;
    this.retryAfterSeconds = params.retryAfterSeconds ?? null;
    this.isNetworkError = params.isNetworkError ?? false;
  }
}

export type SessionEventHandler = (reason: 'expired' | 'inactive') => void;

let globalSessionHandler: SessionEventHandler | null = null;

export function registerSessionEventHandler(handler: SessionEventHandler | null) {
  globalSessionHandler = handler;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  bearerToken?: string | null;
  idempotencyKey?: string;
  isMerchantSession?: boolean;
  signal?: AbortSignal;
}

export interface ApiResult<T> {
  data: T;
  headers: Headers;
  status: number;
}

export async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<ApiResult<T>> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new ApiError({
      status: 0,
      code: 'NETWORK_OFFLINE',
      message: "You're offline. Reconnect to continue.",
      isNetworkError: true,
    });
  }

  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.bearerToken) {
    headers['Authorization'] = `Bearer ${options.bearerToken}`;
  }
  if (options.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }

  let response: Response;
  try {
    response = await fetch(`${ENV.apiBaseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiError({
      status: 0,
      code: 'NETWORK_ERROR',
      message: "Couldn't reach the server. Check your connection and try again.",
      isNetworkError: true,
    });
  }

  const retryAfterRaw = response.headers.get('Retry-After');
  const retryAfterParsed = retryAfterRaw ? Number.parseInt(retryAfterRaw, 10) : NaN;
  const retryAfterSeconds = Number.isFinite(retryAfterParsed) ? retryAfterParsed : null;

  if (response.status === 204) {
    return {
      data: undefined as T,
      headers: response.headers,
      status: response.status,
    };
  }

  let parsed: unknown = null;
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const errBody = parsed as { error?: { code?: string; message?: string } } | null;
    const code = (errBody?.error?.code || (response.status === 429 ? 'RATE_LIMITED' : 'INTERNAL_ERROR')) as ApiErrorCode;
    const message = errBody?.error?.message || `Request failed with status ${response.status}`;

    // Distinguish ACCOUNT_INACTIVE from session expiry across authenticated merchant requests
    if (options.isMerchantSession) {
      if (code === 'ACCOUNT_INACTIVE') {
        globalSessionHandler?.('inactive');
      } else if (
        code === 'SESSION_EXPIRED' ||
        code === 'SESSION_NOT_FOUND' ||
        code === 'SESSION_REVOKED' ||
        code === 'MISSING_AUTH'
      ) {
        globalSessionHandler?.('expired');
      }
    }

    throw new ApiError({
      status: response.status,
      code,
      message,
      retryAfterSeconds,
    });
  }

  return {
    data: parsed as T,
    headers: response.headers,
    status: response.status,
  };
}

/**
 * Maps documented error codes strictly by `error.code` (never `error.message`)
 * to calm, actionable user copy.
 */
export function getFriendlyErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'NETWORK_OFFLINE':
        return "You're offline. Reconnect to load live payment data and continue.";
      case 'NETWORK_ERROR':
        return "Couldn't reach the server. Check your connection and try again.";
      case 'RATE_LIMITED':
        return error.retryAfterSeconds
          ? `Too many requests. Please slow down and try again in ${error.retryAfterSeconds}s.`
          : 'Too many requests. Please slow down a moment and try again.';
      case 'ACCOUNT_INACTIVE':
        return 'Your account has been suspended. Contact support for assistance.';
      case 'SESSION_EXPIRED':
      case 'SESSION_NOT_FOUND':
      case 'SESSION_REVOKED':
      case 'MISSING_AUTH':
        return 'Your session expired. Please sign in with your wallet again.';
      case 'NETWORK_MISMATCH':
        return `Wrong Solana network. Switch your wallet to ${ENV.solanaCluster} and retry.`;
      case 'CHALLENGE_EXPIRED':
      case 'CHALLENGE_CONSUMED':
      case 'CHALLENGE_NOT_FOUND':
      case 'CHALLENGE_MISMATCH':
        return 'Sign-in challenge expired. Please try signing in again.';
      case 'INVALID_SIGNATURE':
        return 'Signature could not be verified. Please retry signing with the connected wallet.';
      case 'MERCHANT_INACTIVE':
        return 'Activate your merchant profile in Settings before creating invoices.';
      case 'NO_PRIMARY_WALLET':
      case 'WALLET_UNVERIFIED':
        return 'Attach a verified settlement wallet in Settings before creating invoices.';
      case 'CURRENCY_REQUIRED':
        return 'Select a pricing currency.';
      case 'PRICE_STALE':
      case 'PRICE_UNAVAILABLE':
      case 'PRICE_UNKNOWN':
        return 'Pricing is temporarily unavailable. Please retry in a moment.';
      case 'IDEMPOTENCY_IN_FLIGHT':
        return 'This request is already being processed. Please wait a moment.';
      case 'IDEMPOTENCY_MISMATCH':
        return 'This request conflicted with a previous submission. Refresh and try again.';
      case 'ACTIVE_ATTEMPT_EXISTS':
        return 'Someone is currently paying this invoice. Please try again in a few minutes.';
      case 'PRICE_MOVED':
        return 'Market price changed while preparing your quote. Refreshing quote…';
      case 'NO_SWAP_PROVIDER':
      case 'UNSUPPORTED_ASSET':
        return 'This payment asset is currently unavailable. Please choose USDC or another supported token.';
      case 'INVOICE_PAID':
        return 'This invoice has already been paid.';
      case 'INVOICE_EXPIRED':
        return 'This invoice has expired.';
      case 'INVOICE_NOT_OPEN':
      case 'INVOICE_NOT_PAYABLE':
        return 'This invoice is no longer open for payment.';
      case 'QUOTE_EXPIRED':
      case 'QUOTE_NOT_ACTIVE':
      case 'QUOTE_ALREADY_CONSUMED':
        return 'Your quote expired. Request a new quote to continue.';
      case 'ATTEMPT_EXPIRED':
      case 'ATTEMPT_TOKEN_MISMATCH':
        return 'Payment session expired. Start over to create a fresh quote.';
      case 'MESSAGE_HASH_MISMATCH':
        return 'Transaction approval no longer matches the prepared message. Please re-sign.';
      case 'SIG_ALREADY_USED':
        return 'This transaction signature has already been submitted.';
      case 'LIVE_SUBMISSION_DISABLED':
        return 'Payments are currently disabled on this environment. Please contact the merchant.';
      case 'REFUND_TO_SELF':
        return 'Destination wallet cannot be the same as your settlement wallet.';
      case 'INSUFFICIENT_REFUNDABLE_BALANCE':
        return 'Refund amount exceeds the available refundable balance.';
      case 'REFUND_NOT_CANCELLABLE':
      case 'REFUND_NOT_AUTHORIZABLE':
      case 'REFUND_NOT_AUTHORIZED':
      case 'REFUND_NOT_PREPARED':
      case 'REFUND_RACE':
        return 'This refund was modified or has moved to another stage. Refresh to see the latest status.';
      case 'INTERNAL_ERROR':
        return 'Service is temporarily unavailable. Please retry.';
      case 'NOT_FOUND':
        return 'The requested record could not be found.';
      case 'VALIDATION_ERROR':
        return error.message || 'Please check the entered details and try again.';
      default:
        return error.message || 'Something went wrong. Please try again.';
    }
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'An unexpected error occurred.';
}

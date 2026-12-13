import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiRequest,
  getFriendlyErrorMessage,
  registerSessionEventHandler,
} from '@/lib/api/client';

describe('apiRequest error handling and session dispatch', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    registerSessionEventHandler(null);
  });

  it('distinguishes ACCOUNT_INACTIVE from SESSION_EXPIRED on merchant session calls', async () => {
    const events: string[] = [];
    registerSessionEventHandler((reason) => events.push(reason));

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 'ACCOUNT_INACTIVE', message: 'User suspended' },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    await expect(
      apiRequest('/merchants', { bearerToken: 'tok', isMerchantSession: true }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_INACTIVE', status: 401 });

    expect(events).toEqual(['inactive']);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 'SESSION_EXPIRED', message: 'Session expired' },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    await expect(
      apiRequest('/invoices', { bearerToken: 'tok', isMerchantSession: true }),
    ).rejects.toMatchObject({ code: 'SESSION_EXPIRED', status: 401 });

    expect(events).toEqual(['inactive', 'expired']);
  });

  it('extracts Retry-After on 429 RATE_LIMITED responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 'RATE_LIMITED', message: 'Too fast' },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'Retry-After': '15',
            },
          },
        ),
      ),
    );

    try {
      await apiRequest('/pay/abc/quote', { method: 'POST', body: { paymentTokenId: '1' } });
      expect.unreachable('Expected ApiError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe('RATE_LIMITED');
      expect((err as ApiError).retryAfterSeconds).toBe(15);
      expect(getFriendlyErrorMessage(err)).toContain('15s');
    }
  });

  it('forwards Idempotency-Key and Bearer headers cleanly', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'inv-1' }), {
        status: 201,
        headers: {
          'content-type': 'application/json',
          'Idempotency-Status': 'fresh',
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await apiRequest<{ id: string }>('/invoices', {
      method: 'POST',
      bearerToken: 'session-abc',
      idempotencyKey: 'idem-123',
      isMerchantSession: true,
      body: { merchantId: 'm1', amountMinor: '10000' },
    });

    expect(res.data.id).toBe('inv-1');
    expect(res.headers.get('Idempotency-Status')).toBe('fresh');
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers['Authorization']).toBe('Bearer session-abc');
    expect(init.headers['Idempotency-Key']).toBe('idem-123');
  });

  it('maps documented error codes to user-safe copy', () => {
    const codes = [
      'PRICE_STALE',
      'ACTIVE_ATTEMPT_EXISTS',
      'MESSAGE_HASH_MISMATCH',
      'LIVE_SUBMISSION_DISABLED',
      'REFUND_TO_SELF',
      'INSUFFICIENT_REFUNDABLE_BALANCE',
      'NETWORK_MISMATCH',
      'SIG_ALREADY_USED',
      'ACCOUNT_INACTIVE',
    ];
    for (const code of codes) {
      const msg = getFriendlyErrorMessage(
        new ApiError({ status: 400, code, message: 'raw server message' }),
      );
      expect(msg).not.toBe('raw server message');
      expect(msg.length).toBeGreaterThan(10);
    }
  });
});

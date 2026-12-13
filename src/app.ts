import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { config } from './config.js';
import { AppError, mapPgError } from './errors.js';
import { NoopPriceProvider } from './pricing/noop.js';
import type { PriceProvider } from './pricing/types.js';
import { NoopSwapProvider } from './swaps/noop.js';
import type { SwapProvider } from './swaps/types.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerInvoiceRoutes } from './routes/invoices.js';
import { registerMerchantRoutes } from './routes/merchants.js';
import { registerPayRoutes } from './routes/pay.js';
import { registerRefundRoutes } from './routes/refunds.js';
import { registerReferenceRoutes } from './routes/reference.js';
import { registerSettlementRoutes } from './routes/settlements.js';
import type { SolanaRpc } from './solana/rpc.js';
import { NoopSolanaRpc } from './solana/rpc-stub.js';

declare module 'fastify' {
  interface FastifyRequest {
    userId: string | null;
    sessionId: string | null;
  }
  interface FastifyInstance {
    rpc: SolanaRpc;
    provider: PriceProvider;
    swapProvider: SwapProvider;
    checkoutBaseUrl: string;
    enableLiveSubmission: boolean;
  }
}

export interface BuildAppOptions {
  rpc?: SolanaRpc;
  provider?: PriceProvider;
  swapProvider?: SwapProvider;
  checkoutBaseUrl?: string;
  enableLiveSubmission?: boolean;
  enableRateLimit?: boolean;
  logLevel?: string;
}

export async function buildApp(opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: opts.logLevel ?? config.LOG_LEVEL,
      base: { service: 'null' },
    },
    // AUD-019: trust X-Forwarded-For from a reverse proxy so per-IP rate
    // limiting and structured logs see the real client IP. Disabled by
    // default to avoid header spoofing when the app is exposed directly.
    ...(config.TRUST_PROXY ? { trustProxy: true } : {}),
  });

  // AUD-019: security headers. CSP disabled because this is a JSON API,
  // not an HTML-serving app; the browser doesn't render anything the
  // backend returns. All other helmet defaults remain on (X-Content-Type-
  // Options, X-Frame-Options, Strict-Transport-Security, etc.).
  await app.register(helmet, {
    contentSecurityPolicy: false,
  });

  // AUD-019: multi-origin CORS via comma-separated CORS_ORIGIN. Credentials
  // are OFF — this API uses Bearer Authorization headers, not cookies, so
  // there's nothing to protect with credentialed CORS.
  //
  // Integration fix (2026-12-11): @fastify/cors defaults to
  // Allow-Methods: GET,HEAD,POST. That silently breaks every browser PATCH,
  // PUT, and DELETE request — the browser refuses to send the actual request
  // after seeing the preflight response. Fixed by explicitly listing all
  // methods the API uses:
  //   GET     — reads (invoices, merchants, checkout, etc.)
  //   POST    — creates (invoices, refunds, submissions, /auth/*)
  //   PATCH   — merchant profile/status updates
  //   DELETE  — none used today, included for forward compat
  //   PUT     — none used today, included for forward compat
  //   HEAD    — CORS preflight, health checks
  //   OPTIONS — CORS preflight
  await app.register(cors, {
    origin: config.CORS_ORIGIN,
    credentials: false,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  });

  // AUD-013: global rate limit. Conservative defaults; stricter overrides
  // are applied per-route on the abuse-sensitive endpoints (auth, quotes,
  // payment submission). Polling routes keep the global limit so a normal
  // 5-10s status poll cycle (12/min) has lots of headroom.
  //
  // Disabled in tests by default (env-gated) so the suite isn't throttled
  // by shared-app-instance request counts. Rate-limit tests build their own
  // app with `enableRateLimit: true`.
  const shouldEnableRateLimit = opts.enableRateLimit ?? config.RATE_LIMIT_ENABLED;
  if (shouldEnableRateLimit) {
    await app.register(rateLimit, {
      global: true,
      max: 100,
      timeWindow: '1 minute',
      // Use the plugin's default 429 response body. Attempts to supply a
      // custom `errorResponseBuilder` with a nested `{error: {...}}` shape
      // were rejected by Fastify 5's reply serializer, producing a 500
      // that bypassed `setErrorHandler`. The default shape is:
      //   { statusCode: 429, error: 'Too Many Requests', message: '...' }
      // which is protocol-correct and consumed by the safety net in
      // `setErrorHandler` below.
    });
  }

  app.decorateRequest('userId', null);
  app.decorateRequest('sessionId', null);
  app.decorate('rpc', opts.rpc ?? new NoopSolanaRpc());
  app.decorate('provider', opts.provider ?? new NoopPriceProvider());
  app.decorate('swapProvider', opts.swapProvider ?? new NoopSwapProvider());
  app.decorate(
    'checkoutBaseUrl',
    (opts.checkoutBaseUrl ?? config.CHECKOUT_BASE_URL).replace(/\/+$/, ''),
  );
  app.decorate(
    'enableLiveSubmission',
    opts.enableLiveSubmission ?? config.ENABLE_LIVE_SUBMISSION,
  );

  app.get('/health', async () => ({
    status: 'ok',
    timestamp: new Date().toISOString(),
  }));

  app.setErrorHandler((err, req, reply) => {
    // AUD-013: some @fastify/rate-limit versions throw a structured error
    // when the limit is exceeded. Detect and translate to the standard
    // 429 RATE_LIMITED response shape rather than falling through to 500.
    const statusCode = (err as { statusCode?: number }).statusCode;
    const code = (err as { code?: string }).code;
    if (statusCode === 429 || code === 'FST_ERR_RATE_LIMIT') {
      reply.status(429).send({
        error: {
          code: 'RATE_LIMITED',
          message: 'Rate limit exceeded',
        },
      });
      return;
    }

    if (err instanceof AppError) {
      reply.status(err.statusCode).send({
        error: { code: err.code, message: err.message },
      });
      return;
    }

    // AUD-017: map expected PostgreSQL constraint violations (23505 unique,
    // 23503 FK) to 409 instead of leaking 500. Unknown DB errors still fall
    // through to the generic 500 handler below.
    const pgMapped = mapPgError(err);
    if (pgMapped) {
      req.log.warn(
        { code: pgMapped.code, constraint: pgMapped.message },
        'mapped pg constraint error',
      );
      reply.status(pgMapped.statusCode).send({
        error: { code: pgMapped.code, message: pgMapped.message },
      });
      return;
    }

    req.log.error({ err }, 'unhandled error');
    reply.status(500).send({
      error: { code: 'INTERNAL_ERROR', message: 'Internal error' },
    });
  });

  await registerAuthRoutes(app);
  await registerMerchantRoutes(app);
  await registerInvoiceRoutes(app);
  await registerPayRoutes(app);
  await registerRefundRoutes(app);
  await registerReferenceRoutes(app);
  await registerSettlementRoutes(app);

  return app;
}